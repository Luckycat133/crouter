"""Bounded, inode-aware oMLX log tailing shared by record and ingest."""
from __future__ import annotations

import io
import os
import stat
import time
from pathlib import Path

from omlx_metrics import OmlxLogParser
from omlx_metrics_store import MAX_LINE_BYTES


class LogTail:
    def __init__(self, path):
        self.path = Path(path).absolute()
        fd = os.open(self.path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0))
        self.file = os.fdopen(fd, "rb")
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            self.file.close()
            raise ValueError("oMLX log is not a regular file")
        self.identity = (info.st_dev, info.st_ino)
        self.parser = OmlxLogParser(str(self.path))
        self.anchor = b""
        self.discarding = False

    def _rewind(self, offset):
        # BufferedReader.seek can retain bytes from the previous generation
        # (including an unfinished line) even when the file was rewritten.
        # Keep the same descriptor but discard all old read-ahead explicitly.
        raw = self.file.detach()
        try:
            raw.seek(offset)
            self.file = io.BufferedReader(raw)
        except BaseException:
            raw.close()
            raise

    def drain(self, accept_partial=False):
        fd = self.file.fileno()
        resets = 0
        while True:
            offset = self.file.tell()
            # A ledger commit yields control to a caller that can spend time
            # fsyncing. Revalidate at EVERY resume, not only between polls.
            # The anchor comes from bytes actually read, never a later pread
            # of a potentially replaced/truncated generation.
            if (os.fstat(fd).st_size < offset or
                    self.anchor and os.pread(fd, len(self.anchor), offset - len(self.anchor)) != self.anchor):
                self._rewind(0)
                self.parser = OmlxLogParser(str(self.path))
                self.anchor = b""
                self.discarding = False
                resets += 1
                if resets >= 4:
                    break  # continuous rewrites cannot monopolize the recorder
                offset = 0
            raw = self.file.readline(MAX_LINE_BYTES + 1)
            if not raw:
                break
            if self.discarding or len(raw) > MAX_LINE_BYTES:
                self.anchor = (self.anchor + raw)[-64:]
                self.discarding = not raw.endswith(b"\n")
                self.parser = OmlxLogParser(str(self.path))
                continue
            if not raw.endswith(b"\n") and not accept_partial:
                # readline's EOF is not a complete live log line; leave the
                # offset and its observed anchor at the previous boundary.
                self._rewind(offset)
                break
            # Publish the consumed-byte anchor before yielding the record.
            # A copytruncate during commit then resets to the new start even
            # if the new file already grew beyond the previous offset.
            self.anchor = (self.anchor + raw)[-64:]
            row = self.parser.feed_line(raw.decode("utf-8", "replace"),
                                        f"{self.identity[0]}:{self.identity[1]}:{offset}")
            if row is not None:
                yield row

    def close(self):
        self.file.close()


class LogFollowers:
    """Retain a rotated/deleted old descriptor long enough for final writes."""
    def __init__(self):
        self.active = {}
        self.retired = {}

    def refresh(self, paths):
        targets = {Path(path).absolute() for path in paths}
        now = time.monotonic()
        for path, tail in list(self.active.items()):
            try:
                info = path.stat()
                same = (info.st_dev, info.st_ino) == tail.identity
            except OSError:
                same = False
            if path not in targets or not same:
                self.retired[tail.identity] = (tail, now + 2.0)
                del self.active[path]
        for path in targets:
            if path in self.active:
                continue
            try:
                info = path.stat()
                if not stat.S_ISREG(info.st_mode):
                    continue
                identity = (info.st_dev, info.st_ino)
                if any(tail.identity == identity for tail in self.active.values()):
                    continue
                if identity in self.retired:
                    tail, _ = self.retired.pop(identity)
                    self.active[path] = tail
                else:
                    self.active[path] = LogTail(path)
            except (OSError, ValueError):
                continue

    def drain(self, final=False):
        now = time.monotonic()
        # Consume the old inode's last complete lines before the new one.
        for key, (tail, deadline) in list(self.retired.items()):
            before = tail.file.tell()
            yield from tail.drain()
            if tail.file.tell() != before:
                self.retired[key] = (tail, now + 2.0)
            elif final or now >= deadline:
                tail.close()
                del self.retired[key]
        for tail in self.active.values():
            yield from tail.drain()
        # Keep retired file-descriptor count bounded during rapid rotation.
        while len(self.retired) > 32:
            key = next(iter(self.retired))
            tail, _ = self.retired.pop(key)
            tail.close()

    def close(self):
        for tail in self.active.values():
            tail.close()
        for tail, _ in self.retired.values():
            tail.close()
        self.active.clear()
        self.retired.clear()
