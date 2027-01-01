"""Private append-only oMLX JSONL ledger, recovery and bounded sample reads."""
from __future__ import annotations

import csv
import errno
import fcntl
import hashlib
import json
import os
import stat
import tempfile
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional

from omlx_metrics import align_power, merge_samples, number

MAX_LINE_BYTES = 1024 * 1024
SAMPLE_BRACKET_SECONDS = 150


def _same_file(path, fd):
    a, b = os.stat(path, follow_symlinks=False), os.fstat(fd)
    return stat.S_ISREG(a.st_mode) and (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)


def _open_regular(path, flags):
    fd = os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0), 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not _same_file(path, fd):
            raise ValueError("invalid or linked telemetry file")
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def _locked(path):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = _open_regular(path, os.O_RDWR | os.O_CREAT | os.O_APPEND)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        if not _same_file(path, fd):
            raise ValueError("telemetry file changed while acquiring lock")
        os.fchmod(fd, 0o600)
        yield fd
    finally:
        os.close(fd)


def _sync_dir(directory):
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(directory, flags)
    try:
        try:
            os.fsync(fd)
        except OSError as error:
            # Some mounted filesystems do not implement directory fsync.
            if error.errno not in (errno.EINVAL, errno.ENOTSUP):
                raise
    finally:
        os.close(fd)


def _write_all(fd, data):
    pos = 0
    while pos < len(data):
        count = os.write(fd, data[pos:])
        if count <= 0:
            raise OSError("short telemetry write")
        pos += count


def _repair_tail(fd, path):
    size = os.fstat(fd).st_size
    if not size or os.pread(fd, 1, size - 1) == b"\n":
        return size
    length = min(size, MAX_LINE_BYTES + 1)
    tail = os.pread(fd, length, size - length)
    last = tail.rfind(b"\n")
    if last < 0 and length < size:
        raise ValueError("unterminated telemetry row exceeds recovery bound")
    pending = tail[last + 1:]
    try:
        complete = isinstance(json.loads(pending), dict)
    except (ValueError, UnicodeError):
        complete = False
    if not _same_file(path, fd):
        raise ValueError("telemetry file changed before tail recovery")
    if complete:
        # Preserve a valid legacy final JSON object without its newline.
        _write_all(fd, b"\n")
        os.fsync(fd)
        return size + 1
    # Preserve interrupted bytes before retiring only the incomplete suffix.
    recovery = path.with_name(path.name + ".recovery-" + uuid.uuid4().hex + ".partial")
    backup = _open_regular(recovery, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        _write_all(backup, pending)
        os.fsync(backup)
    finally:
        os.close(backup)
    _sync_dir(path.parent)
    if not _same_file(path, fd) or os.fstat(fd).st_size != size:
        raise ValueError("telemetry file changed during tail recovery")
    os.ftruncate(fd, size - len(pending))
    os.fsync(fd)
    return size - len(pending)


def _append(fd, path, record):
    data = (json.dumps(record, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")
    if len(data) > MAX_LINE_BYTES:
        raise ValueError("telemetry record exceeds line limit")
    if not _same_file(path, fd):
        raise ValueError("telemetry append destination changed")
    start = os.fstat(fd).st_size
    try:
        _write_all(fd, data)
        os.fsync(fd)
        if start == 0:
            _sync_dir(path.parent)
    except BaseException:
        # A partial append is recoverable under this private cooperative
        # writer lock. Preserve unrelated bytes if the destination changed.
        if _same_file(path, fd):
            size = os.fstat(fd).st_size
            if start <= size <= start + len(data) and os.pread(fd, size - start, start) == data[:size-start]:
                os.ftruncate(fd, start)
                os.fsync(fd)
        raise


def atomic_append_jsonl(path: Path, record: Dict[str, Any]) -> None:
    with _locked(path) as fd:
        _repair_tail(fd, path)
        _append(fd, path, record)


def _rows(file):
    # Skip an invalid or oversized row as data, not an exception in a
    # long-running recorder/summary. Never read an unbounded physical line.
    while True:
        raw = file.readline(MAX_LINE_BYTES + 1)
        if not raw:
            return
        if len(raw) > MAX_LINE_BYTES:
            while raw and not raw.endswith(b"\n"):
                raw = file.readline(MAX_LINE_BYTES + 1)
            continue
        try:
            value = json.loads(raw)
            if isinstance(value, dict):
                yield value
        except (ValueError, UnicodeError):
            continue


def read_jsonl(path: Path):
    try:
        fd = _open_regular(path, os.O_RDONLY)
    except FileNotFoundError:
        return
    with os.fdopen(fd, "rb") as file:
        fcntl.flock(fd, fcntl.LOCK_SH)
        if not _same_file(path, fd):
            raise ValueError("telemetry file changed during read")
        yield from _rows(file)


def load_samples_for_range(out_dir: Path, start_ts: float, end_ts: float) -> List[Dict[str, Any]]:
    if number(start_ts) is None or number(end_ts) is None or end_ts < start_ts:
        return []
    try:
        cur = datetime.fromtimestamp(start_ts - SAMPLE_BRACKET_SECONDS).date()
        final = datetime.fromtimestamp(end_ts + SAMPLE_BRACKET_SECONDS).date()
    except (ValueError, OverflowError, OSError):
        return []
    # Corrupt historical timestamps must not expand into years of globbing.
    if (final - cur).days > 32:
        return []
    rows = []
    while cur <= final:
        for sample in read_jsonl(out_dir / f"samples-{cur.isoformat()}.jsonl"):
            ts = number(sample.get("ts"))
            if ts is not None and start_ts - SAMPLE_BRACKET_SECONDS <= ts <= end_ts + SAMPLE_BRACKET_SECONDS:
                rows.append(sample)
        cur += timedelta(days=1)
    return rows


def _legacy_key(row):
    return (str(row.get("source_log", "")), str(row.get("model", "")), str(row.get("api", "")),
            number(row.get("ended_ts")), number(row.get("output_tokens")),
            number(row.get("request_seconds")))


def _legacy_engine_key(row):
    request_id = row.get("request_id")
    if not isinstance(request_id, str) or not request_id:
        return None
    return (request_id, *_legacy_key(row)[1:])


class RequestLedger:
    """Actual committed rows are the source of truth, not a stale ID sidecar.

    A live process incrementally indexes any rows committed by its peers
    under the private writer lock. Reopening/recovery scans the durable
    ledger once; exact event IDs never expire merely because a cache was full.
    """

    def __init__(self, out_dir: Path):
        self.out_dir = out_dir.resolve()
        self.path = self.out_dir / "requests.jsonl"
        self.offset = 0
        self.identity = None
        self.anchor = b""
        self.ids = set()
        self.legacy = set()
        self.legacy_engine = set()

    def _remember(self, row):
        record_id = row.get("record_id")
        if isinstance(record_id, str) and record_id:
            self.ids.add(record_id)
        elif isinstance(row.get("model"), str):
            self.legacy.add(_legacy_key(row))
            key = _legacy_engine_key(row)
            if key:
                self.legacy_engine.add(key)

    def _sync(self, fd):
        info = os.fstat(fd)
        identity = (info.st_dev, info.st_ino)
        if (self.identity != identity or info.st_size < self.offset or
                (self.anchor and os.pread(fd, len(self.anchor), self.offset - len(self.anchor)) != self.anchor)):
            self.identity = identity
            self.offset = 0
            self.anchor = b""
            self.ids.clear()
            self.legacy.clear()
            self.legacy_engine.clear()
        with os.fdopen(os.dup(fd), "rb") as file:
            file.seek(self.offset)
            for row in _rows(file):
                self._remember(row)
            self.offset = file.tell()
        self.anchor = os.pread(fd, min(64, self.offset), max(0, self.offset - 64))

    def commit(self, record: Dict[str, Any], recent_samples: Optional[List[Dict[str, Any]]] = None) -> bool:
        with _locked(self.out_dir / "requests.lock"):
            with _locked(self.path) as fd:
                _repair_tail(fd, self.path)
                self._sync(fd)
                rid = record.get("record_id")
                if not isinstance(rid, str) or not rid:
                    rid = hashlib.sha256(repr(_legacy_key(record)).encode("utf-8")).hexdigest()
                    record["record_id"] = rid
                if rid in self.ids or _legacy_key(record) in self.legacy or _legacy_engine_key(record) in self.legacy_engine:
                    return False
                start, end = float(record["started_ts"]), float(record["ended_ts"])
                recent = merge_samples(recent_samples or [])
                # A nonempty memory window is not necessarily a complete
                # request window (another sampler, rotation, or a new session).
                if not recent or recent[0]["ts"] > start or recent[-1]["ts"] < end:
                    recent = merge_samples(load_samples_for_range(self.out_dir, start, end) + recent)
                else:
                    # Recover gaps from the shared on-disk sampler as needed.
                    bounded = [r for r in recent if start - 2.5 <= r["ts"] <= end + 2.5]
                    if any(b["ts"] - a["ts"] > 2.5 for a, b in zip(bounded, bounded[1:])):
                        recent = merge_samples(load_samples_for_range(self.out_dir, start, end) + recent)
                record.update(align_power(recent, start, record.get("decode_started_ts"), end,
                    float(record["request_seconds"]), record.get("decode_seconds"), int(record["output_tokens"] or 0)))
                dec = number(record.get("decode_tok_s"), True)
                for metric, key in (("system", "decode_avg_system_watts"), ("gpu", "decode_avg_gpu_watts")):
                    watts = number(record.get(key), True)
                    coverage = number(record.get("decode_power_coverage_seconds" if metric == "system" else "decode_gpu_coverage_seconds"), True)
                    phase = number(record.get("decode_seconds"), True)
                    record[f"decode_tok_per_{metric}_watt"] = (
                        round(dec / watts, 4) if dec and watts and coverage is not None and phase
                        and coverage >= phase - 0.002 else None)
                _append(fd, self.path, record)
                self._sync(fd)
                return True


def commit_request(out_dir: Path, record: Dict[str, Any], recent_samples: Optional[List[Dict[str, Any]]] = None) -> bool:
    return RequestLedger(out_dir).commit(record, recent_samples)


def write_csv(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    def preimage():
        try:
            at = os.lstat(path)
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(at.st_mode) or at.st_nlink != 1:
            raise ValueError("CSV destination is linked or not a regular file")
        return at.st_dev, at.st_ino, at.st_size, at.st_mtime_ns, at.st_ctime_ns

    expected = preimage()
    keys = list(dict.fromkeys(k for row in rows for k in row))
    with tempfile.NamedTemporaryFile("w", encoding="utf-8-sig", newline="", dir=path.parent, prefix=".omlx-csv-", delete=False) as file:
        temp = Path(file.name)
        try:
            writer = csv.DictWriter(file, fieldnames=keys)
            writer.writeheader()
            writer.writerows(rows)
            file.flush()
            os.fsync(file.fileno())
            file.close()
            if preimage() != expected:
                raise ValueError("CSV destination changed during export")
            os.replace(temp, path)
            _sync_dir(path.parent)
        finally:
            temp.unlink(missing_ok=True)
