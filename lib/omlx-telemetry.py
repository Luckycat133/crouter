#!/usr/bin/env python3
"""Zero-sudo oMLX speed + Apple Silicon power telemetry recorder and summarizer.

Collects per-second hardware power/GPU/temperature/memory/swap samples via
macOS libIOReport.dylib + AppleSMC (no sudo required), tails oMLX server logs
for exact per-request prefill/decode/cache/MTP/MoE metrics, aligns requests
with hardware power windows, and stores append-only JSONL datasets.
"""
from __future__ import annotations

import argparse
import ctypes
import fcntl
import glob
import json
import os
import re
import signal
import statistics
import struct
import subprocess
import sys
import time
import http.client
import math
import socket
import stat
import threading
from ctypes import POINTER, Structure, c_char_p, c_int32, c_int64, c_size_t, c_uint8, c_uint16, c_uint32, c_void_p
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from omlx_metrics import (
    SCHEMA_VERSION, OmlxLogParser, align_power, iso_from_epoch, local_tz, parse_log_ts,
    number, merge_samples,
)

DEFAULT_METRICS_DIR = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state"))) / "crouter/omlx-metrics"


from omlx_metrics_store import (
    RequestLedger, atomic_append_jsonl, commit_request, load_samples_for_range,
    read_jsonl, write_csv,
)
from omlx_log_tail import LogTail, LogFollowers


class _SMCKeyData_vers_t(Structure):
    _fields_ = [("major", c_uint8), ("minor", c_uint8), ("build", c_uint8), ("reserved", c_uint8), ("release", c_uint16)]


class _SMCKeyData_pLimitData_t(Structure):
    _fields_ = [("version", c_uint16), ("length", c_uint16), ("cpuPLimit", c_uint32), ("gpuPLimit", c_uint32), ("memPLimit", c_uint32)]


class _SMCKeyData_keyInfo_t(Structure):
    _fields_ = [("dataSize", c_uint32), ("dataType", c_uint32), ("dataAttributes", c_uint8)]


class _SMCKeyData_t(Structure):
    _fields_ = [
        ("key", c_uint32), ("vers", _SMCKeyData_vers_t), ("pLimitData", _SMCKeyData_pLimitData_t),
        ("keyInfo", _SMCKeyData_keyInfo_t), ("result", c_uint8), ("status", c_uint8),
        ("data8", c_uint8), ("data32", c_uint32), ("bytes", c_uint8 * 32),
    ]


class AppleHardwareProbe:
    """Passwordless Apple Silicon IOReport + AppleSMC + memory/swap probe."""

    def __init__(self) -> None:
        self._cf = None
        self._ior = None
        self._energy_sub = None
        self._energy_ch = None
        self._gpu_sub = None
        self._gpu_ch = None
        self._prev_energy = None
        self._prev_gpu = None
        self._prev_mono = None
        self._iokit = None
        self._smc_conn = 0
        self._smc_info_cache: Dict[str, Tuple[int, str]] = {}
        self._init_ioreport()
        self._init_smc()

    def _cfstr(self, text: str):
        return self._cf.CFStringCreateWithCString(None, text.encode("utf-8"), 0x08000100)

    def _pystr(self, ref) -> str:
        if not ref:
            return ""
        buf = ctypes.create_string_buffer(256)
        if self._cf.CFStringGetCString(ref, buf, 256, 0x08000100):
            return buf.value.decode("utf-8", errors="replace")
        return ""

    def _init_ioreport(self) -> None:
        try:
            cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
            ior = ctypes.CDLL("/usr/lib/libIOReport.dylib")
            for fn, at, rt in [
                ("CFStringCreateWithCString", [c_void_p, c_char_p, c_uint32], c_void_p),
                ("CFStringGetCString", [c_void_p, c_char_p, c_int64, c_uint32], ctypes.c_bool),
                ("CFDictionaryGetValue", [c_void_p, c_void_p], c_void_p),
                ("CFArrayGetCount", [c_void_p], c_int64),
                ("CFArrayGetValueAtIndex", [c_void_p, c_int64], c_void_p),
                ("CFRelease", [c_void_p], None),
            ]:
                setattr(getattr(cf, fn), "argtypes", at)
                setattr(getattr(cf, fn), "restype", rt)
            for fn, at, rt in [
                ("IOReportCopyChannelsInGroup", [c_void_p, c_void_p, c_int64, c_int64, c_int64], c_void_p),
                ("IOReportCreateSubscription", [c_void_p, c_void_p, POINTER(c_void_p), c_int64, c_void_p], c_void_p),
                ("IOReportCreateSamples", [c_void_p, c_void_p, c_void_p], c_void_p),
                ("IOReportCreateSamplesDelta", [c_void_p, c_void_p, c_void_p], c_void_p),
                ("IOReportChannelGetChannelName", [c_void_p], c_void_p),
                ("IOReportChannelGetUnitLabel", [c_void_p], c_void_p),
                ("IOReportChannelGetFormat", [c_void_p], c_int32),
                ("IOReportSimpleGetIntegerValue", [c_void_p, c_int32], c_int64),
                ("IOReportStateGetCount", [c_void_p], c_int32),
                ("IOReportStateGetNameForIndex", [c_void_p, c_int32], c_void_p),
                ("IOReportStateGetResidency", [c_void_p, c_int32], c_int64),
            ]:
                setattr(getattr(ior, fn), "argtypes", at)
                setattr(getattr(ior, fn), "restype", rt)
            self._cf = cf
            self._ior = ior
            self._k_channels = self._cfstr("IOReportChannels")

            grp_e = self._cfstr("Energy Model")
            ch_e = ior.IOReportCopyChannelsInGroup(grp_e, None, 0, 0, 0)
            cf.CFRelease(grp_e)
            if ch_e:
                sub_ch = c_void_p()
                sub = ior.IOReportCreateSubscription(None, ch_e, ctypes.byref(sub_ch), 0, None)
                cf.CFRelease(ch_e)
                if sub:
                    self._energy_sub = sub
                    self._energy_ch = sub_ch

            grp_g = self._cfstr("GPU Stats")
            sub_g = self._cfstr("GPU Performance States")
            ch_g = ior.IOReportCopyChannelsInGroup(grp_g, sub_g, 0, 0, 0)
            cf.CFRelease(grp_g)
            cf.CFRelease(sub_g)
            if ch_g:
                sub_ch_g = c_void_p()
                sub_gpu = ior.IOReportCreateSubscription(None, ch_g, ctypes.byref(sub_ch_g), 0, None)
                cf.CFRelease(ch_g)
                if sub_gpu:
                    self._gpu_sub = sub_gpu
                    self._gpu_ch = sub_ch_g

            self._prime_ioreport()
        except Exception:
            self._cf = None
            self._ior = None

    def _prime_ioreport(self) -> None:
        if not self._ior:
            return
        self._prev_mono = time.monotonic()
        if self._energy_sub:
            self._prev_energy = self._ior.IOReportCreateSamples(self._energy_sub, self._energy_ch, None)
        if self._gpu_sub:
            self._prev_gpu = self._ior.IOReportCreateSamples(self._gpu_sub, self._gpu_ch, None)

    def _init_smc(self) -> None:
        try:
            iokit = ctypes.CDLL("/System/Library/Frameworks/IOKit.framework/IOKit")
            iokit.IOServiceMatching.argtypes = [c_char_p]
            iokit.IOServiceMatching.restype = c_void_p
            iokit.IOServiceGetMatchingService.argtypes = [c_uint32, c_void_p]
            iokit.IOServiceGetMatchingService.restype = c_uint32
            iokit.IOServiceOpen.argtypes = [c_uint32, c_uint32, c_uint32, POINTER(c_uint32)]
            iokit.IOServiceOpen.restype = c_int32
            iokit.IOConnectCallStructMethod.argtypes = [c_uint32, c_uint32, c_void_p, c_size_t, c_void_p, POINTER(c_size_t)]
            iokit.IOConnectCallStructMethod.restype = c_int32
            iokit.IOServiceClose.argtypes = [c_uint32]
            iokit.IOServiceClose.restype = c_int32
            libsys = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
            task = c_uint32.in_dll(libsys, "mach_task_self_").value
            svc = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(b"AppleSMC"))
            conn = c_uint32()
            if svc and iokit.IOServiceOpen(svc, task, 0, ctypes.byref(conn)) == 0:
                self._iokit = iokit
                self._smc_conn = conn.value
        except Exception:
            self._iokit = None
            self._smc_conn = 0

    def _read_smc_float(self, key_str: str) -> Optional[float]:
        if not self._iokit or not self._smc_conn:
            return None
        try:
            k = struct.unpack(">I", key_str.encode("ascii"))[0]
            info = self._smc_info_cache.get(key_str)
            if info is None:
                inp = _SMCKeyData_t()
                out = _SMCKeyData_t()
                inp.key = k
                inp.data8 = 9
                sz = c_size_t(ctypes.sizeof(out))
                if self._iokit.IOConnectCallStructMethod(self._smc_conn, 2, ctypes.byref(inp), ctypes.sizeof(inp), ctypes.byref(out), ctypes.byref(sz)) != 0:
                    return None
                ds = int(out.keyInfo.dataSize)
                dt = struct.pack(">I", out.keyInfo.dataType).decode("ascii", "replace")
                info = (ds, dt)
                self._smc_info_cache[key_str] = info
            ds, dt = info
            if dt != "flt " or ds != 4:
                return None
            inp2 = _SMCKeyData_t()
            out2 = _SMCKeyData_t()
            inp2.key = k
            inp2.keyInfo.dataSize = ds
            inp2.data8 = 5
            sz2 = c_size_t(ctypes.sizeof(out2))
            if self._iokit.IOConnectCallStructMethod(self._smc_conn, 2, ctypes.byref(inp2), ctypes.sizeof(inp2), ctypes.byref(out2), ctypes.byref(sz2)) != 0:
                return None
            val = struct.unpack("<f", bytes(out2.bytes[:4]))[0]
            if val != val or val < -50 or val > 2000:
                return None
            return round(float(val), 2)
        except Exception:
            return None

    def _sample_ioreport(self) -> Dict[str, Optional[float]]:
        out: Dict[str, Optional[float]] = {"gpu_watts": None, "gpu_active_pct": None}
        if not self._ior or not self._cf or self._prev_mono is None:
            return out
        now = time.monotonic()
        dt = now - self._prev_mono
        if dt <= 0.05:
            return out
        self._prev_mono = now

        if self._energy_sub and self._prev_energy:
            cur = self._ior.IOReportCreateSamples(self._energy_sub, self._energy_ch, None)
            if cur:
                delta = self._ior.IOReportCreateSamplesDelta(self._prev_energy, cur, None)
                self._cf.CFRelease(self._prev_energy)
                self._prev_energy = cur
                if delta:
                    arr = self._cf.CFDictionaryGetValue(delta, self._k_channels)
                    if arr:
                        gpu_w = 0.0
                        saw_gpu = False
                        for i in range(self._cf.CFArrayGetCount(arr)):
                            it = self._cf.CFArrayGetValueAtIndex(arr, i)
                            if self._ior.IOReportChannelGetFormat(it) != 1:
                                continue
                            name = self._pystr(self._ior.IOReportChannelGetChannelName(it))
                            if name == "GPU Energy" or name.endswith("_GPU Energy"):
                                unit = self._pystr(self._ior.IOReportChannelGetUnitLabel(it)).strip()
                                scale = {"J": 1.0, "mJ": 1e-3, "uJ": 1e-6, "nJ": 1e-9}.get(unit, 0.0)
                                val = self._ior.IOReportSimpleGetIntegerValue(it, 0)
                                if scale > 0 and val >= 0:
                                    gpu_w += (val * scale) / dt
                                    saw_gpu = True
                        if saw_gpu:
                            out["gpu_watts"] = round(gpu_w, 2)
                    self._cf.CFRelease(delta)

        if self._gpu_sub and self._prev_gpu:
            cur_g = self._ior.IOReportCreateSamples(self._gpu_sub, self._gpu_ch, None)
            if cur_g:
                delta_g = self._ior.IOReportCreateSamplesDelta(self._prev_gpu, cur_g, None)
                self._cf.CFRelease(self._prev_gpu)
                self._prev_gpu = cur_g
                if delta_g:
                    arr = self._cf.CFDictionaryGetValue(delta_g, self._k_channels)
                    if arr:
                        for i in range(self._cf.CFArrayGetCount(arr)):
                            it = self._cf.CFArrayGetValueAtIndex(arr, i)
                            if self._pystr(self._ior.IOReportChannelGetChannelName(it)) == "GPUPH":
                                cnt = self._ior.IOReportStateGetCount(it)
                                total = 0
                                idle = 0
                                for j in range(cnt):
                                    res = self._ior.IOReportStateGetResidency(it, j)
                                    total += res
                                    sname = self._pystr(self._ior.IOReportStateGetNameForIndex(it, j))
                                    if sname in ("OFF", "IDLE", "DOWN"):
                                        idle += res
                                if total > 0:
                                    out["gpu_active_pct"] = round(100.0 * (total - idle) / total, 1)
                                break
                    self._cf.CFRelease(delta_g)
        return out

    @staticmethod
    def _sample_memory() -> Dict[str, Optional[float]]:
        out: Dict[str, Optional[float]] = {"swap_used_mb": None, "memory_wired_gb": None, "memory_active_gb": None}
        try:
            swap = subprocess.check_output(["sysctl", "-n", "vm.swapusage"], text=True, timeout=2)
            m = re.search(r"used\s*=\s*([\d.]+)([KMG])", swap)
            if m:
                val = float(m[1])
                unit = m[2]
                out["swap_used_mb"] = round(val * (1024.0 if unit == "G" else (1.0 / 1024.0 if unit == "K" else 1.0)), 2)
        except Exception:
            pass
        try:
            vm = subprocess.check_output(["vm_stat"], text=True, timeout=2)
            pm = re.search(r"page size of (\d+) bytes", vm)
            page = int(pm[1]) if pm else 16384
            wm = re.search(r"Pages wired down:\s+(\d+)\.", vm)
            am = re.search(r"Pages active:\s+(\d+)\.", vm)
            if wm:
                out["memory_wired_gb"] = round(int(wm[1]) * page / (1024 ** 3), 2)
            if am:
                out["memory_active_gb"] = round(int(am[1]) * page / (1024 ** 3), 2)
        except Exception:
            pass
        return out

    def sample(self, health_url: Optional[str] = None) -> Dict[str, Any]:
        ts = time.time()
        ior = self._sample_ioreport()
        mem = self._sample_memory()
        rec: Dict[str, Any] = {
            "schema": SCHEMA_VERSION,
            "ts": round(ts, 3),
            "timestamp": iso_from_epoch(ts),
            "system_watts": self._read_smc_float("PSTR"),
            "gpu_watts": ior["gpu_watts"],
            "mem_vr_watts": self._read_smc_float("PMVR"),
            "cpu_rail_watts": self._read_smc_float("PHPC"),
            "gpu_active_pct": ior["gpu_active_pct"],
            "cpu_temp_c": self._read_smc_float("Tp01"),
            "gpu_temp_c": self._read_smc_float("Tg0f"),
            "swap_used_mb": mem["swap_used_mb"],
            "memory_wired_gb": mem["memory_wired_gb"],
            "memory_active_gb": mem["memory_active_gb"],
            "omlx_pid": None,
            "omlx_status": None,
            "model_memory_gb": None,
        }
        if health_url:
            body = read_local_health(health_url)
            if body is not None:
                rec["omlx_pid"] = body.get("pid")
                rec["omlx_status"] = body.get("status")
                memory = number(body["engine_pool"].get("current_model_memory"), True)
                if memory is not None:
                    rec["model_memory_gb"] = round(memory / 1e9, 2)
        return rec

    def close(self) -> None:
        if self._cf:
            for ref in (self._prev_energy, self._prev_gpu, self._energy_ch, self._gpu_ch, self._k_channels):
                if ref:
                    try:
                        self._cf.CFRelease(ref)
                    except Exception:
                        pass
            self._prev_energy = self._prev_gpu = None
        if self._iokit and self._smc_conn:
            try:
                self._iokit.IOServiceClose(self._smc_conn)
            except Exception:
                pass
            self._smc_conn = 0


def discover_active_omlx_logs() -> List[Path]:
    found: List[Path] = []
    # 1. Active crouter session logs in TMPDIR / /var/folders
    patterns = [
        "/var/folders/*/*/T/crouter-omlx-session.*/server.log",
        "/tmp/crouter-omlx-session.*/server.log",
    ]
    tmp_env = os.environ.get("TMPDIR")
    if tmp_env:
        patterns.insert(0, str(Path(tmp_env) / "crouter-omlx-session.*/server.log"))
    for pat in patterns:
        for p in sorted(glob.glob(pat)):
            path = Path(p)
            if path.exists() and path not in found:
                found.append(path)
    # 2. LaunchAgent / default oMLX log
    default_log = Path.home() / ".omlx/omlx.log"
    if default_log.exists():
        found.append(default_log)
    return found


def omlx_is_running() -> bool:
    try:
        rc = subprocess.run(["pgrep", "-f", "omlx-server|omlx/bin/omlx serve|omlx-steer/deploy/launch.py serve"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2).returncode
        return rc == 0
    except Exception:
        return False


def read_local_health(url: str) -> Optional[Dict[str, Any]]:
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/health", url)
    if not match or int(match[1]) > 65535:
        return None
    connection = http.client.HTTPConnection("127.0.0.1", int(match[1]), timeout=1.5)
    deadline = time.monotonic() + 1.5
    timer = None
    try:
        connection.connect()
        sock = connection.sock

        def interrupt():
            try:
                if sock is not None:
                    sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

        # A connected peer can drip headers or chunks. Bound the entire
        # optional diagnostic, not just each socket read's idle period.
        timer = threading.Timer(max(0.0, deadline - time.monotonic()), interrupt)
        timer.daemon = True
        timer.start()
        connection.request("GET", "/health", headers={"Accept": "application/json", "Connection": "close"})
        response = connection.getresponse()
        if response.status not in (200, 503):
            return None
        chunks = []
        size = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return None
            if sock is not None:
                sock.settimeout(remaining)
            chunk = response.read1(min(8192, 65537 - size))
            if not chunk:
                break
            size += len(chunk)
            if size > 65536:
                return None
            chunks.append(chunk)
        body = json.loads(b"".join(chunks))
        if (isinstance(body, dict) and type(body.get("pid")) is int and body["pid"] > 1
                and (response.status, body.get("status")) in ((200, "healthy"), (503, "loading"))
                and isinstance(body.get("engine_pool"), dict)):
            return body
    except (OSError, ValueError, http.client.HTTPException):
        pass
    finally:
        if timer is not None:
            timer.cancel()
        connection.close()
    return None


def watch_identity(pid: int) -> Optional[str]:
    if pid <= 1:
        return None
    try:
        raw = subprocess.check_output(["ps", "-p", str(pid), "-o", "stat=", "-o", "lstart="],
                                      text=True, timeout=2, stderr=subprocess.DEVNULL,
                                      env={**os.environ, "LC_ALL": "C", "LANG": "C"}).strip()
        state, stamp = raw.split(None, 1)
        return stamp if stamp and not state.startswith("Z") else None
    except (ValueError, OSError, subprocess.SubprocessError):
        return None


def cmd_record(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    ledger = RequestLedger(out_dir)
    stop_flag = {"stop": False}

    def on_signal(_signum, _frame):
        stop_flag["stop"] = True

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    owner_stamp = watch_identity(args.watch_pid) if args.watch_pid else None
    if args.watch_pid and owner_stamp is None:
        return 0
    interval = float(args.interval)
    if not math.isfinite(interval) or interval <= 0:
        raise ValueError("invalid telemetry interval")
    interval = max(0.25, interval)
    health_url = args.url.rstrip("/") + "/health"
    followers = LogFollowers()
    recent_samples: List[Dict[str, Any]] = []
    session_started = time.time()
    session_requests = 0
    probe: Optional[AppleHardwareProbe] = None
    hw_lock_fd = None

    def try_hardware():
        nonlocal probe, hw_lock_fd
        if args.no_hardware or probe is not None:
            return
        flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(out_dir / "hardware.lock", flags, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("invalid hardware sampler lock")
            os.fchmod(fd, 0o600)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(fd)
            return
        except BaseException:
            os.close(fd)
            raise
        try:
            probe = AppleHardwareProbe()
            hw_lock_fd = fd
        except Exception:
            # An unavailable hardware probe does not disable logfile
            # capture. Another iteration can acquire the sampler again.
            os.close(fd)
            probe = None

    def drain(final=False):
        return sum(ledger.commit(row, recent_samples) for row in followers.drain(final))

    def refresh():
        if args.follow_all:
            if omlx_is_running():
                followers.refresh(discover_active_omlx_logs())
            else:
                followers.refresh([])
                return False
        else:
            followers.refresh([Path(args.log).expanduser()] if args.log else [])
        return True

    try:
        while not stop_flag["stop"]:
            if args.watch_pid and watch_identity(args.watch_pid) != owner_stamp:
                break
            running = refresh()
            if running:
                # A different recorder may release the hardware sampler
                # later; retry its nonblocking lease rather than lose all
                # power data for the rest of this overlapping session.
                try_hardware()
                if probe is not None:
                    try:
                        sample = probe.sample(health_url=health_url)
                    except Exception:
                        # Hardware instrumentation is optional. Release a
                        # failed lease and keep consuming complete log lines.
                        try:
                            probe.close()
                        finally:
                            probe = None
                            if hw_lock_fd is not None:
                                os.close(hw_lock_fd)
                                hw_lock_fd = None
                        sample = None
                    if sample is not None:
                        sample["sample_interval_s"] = interval
                        day = datetime.fromtimestamp(sample["ts"]).date().isoformat()
                        atomic_append_jsonl(out_dir / f"samples-{day}.jsonl", sample)
                        recent_samples.append(sample)
                        cutoff = sample["ts"] - 900
                        recent_samples = [row for row in recent_samples if row["ts"] >= cutoff]
            elif probe is not None:
                # Follow-all goes idle without holding the global hardware
                # lease away from an active explicitly targeted recorder.
                probe.close()
                probe = None
                if hw_lock_fd is not None:
                    os.close(hw_lock_fd)
                    hw_lock_fd = None
            session_requests += drain()
            sleep_end = time.monotonic() + (interval if running else 5.0)
            while not stop_flag["stop"] and time.monotonic() < sleep_end:
                time.sleep(min(0.2, max(0.01, sleep_end - time.monotonic())))
    finally:
        # Retire source descriptors only after their last complete lines have
        # been drained, including a rotation immediately before cancellation.
        try:
            refresh()
            session_requests += drain(final=True)
            if not args.follow_all and session_requests > 0:
                atomic_append_jsonl(out_dir / "sessions.jsonl", {
                    "schema": SCHEMA_VERSION,
                    "session_id": args.session_id or f"omlx-{int(session_started)}-{os.getpid()}",
                    "started_at": iso_from_epoch(session_started),
                    "ended_at": iso_from_epoch(time.time()),
                    "duration_seconds": round(time.time() - session_started, 2),
                    "requests_recorded": session_requests,
                    "source_log": args.log or "",
                })
        finally:
            followers.close()
            if probe is not None:
                probe.close()
            if hw_lock_fd is not None:
                os.close(hw_lock_fd)
    return 0


def cmd_ingest(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).expanduser().resolve()
    ledger = RequestLedger(out_dir)
    added = 0
    for log_arg in args.log:
        try:
            tail = LogTail(Path(log_arg).expanduser())
        except FileNotFoundError:
            continue
        try:
            for row in tail.drain(accept_partial=True):
                if ledger.commit(row):
                    added += 1
        finally:
            tail.close()
    print(f"ingested {added} new request(s) into {out_dir / 'requests.jsonl'}")
    return 0


def _pct(vals: List[float], p: float) -> Optional[float]:
    if not vals:
        return None
    s = sorted(vals)
    idx = min(len(s) - 1, max(0, int(round((len(s) - 1) * p))))
    return round(s[idx], 2)


def _fmt(v: Optional[float], suffix: str = "") -> str:
    return "-" if v is None else f"{v:.2f}{suffix}"


def cmd_summary(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).expanduser()
    req_path = out_dir / "requests.jsonl"
    if not req_path.exists():
        print(f"No recorded requests yet in {req_path}")
        return 0
    rows: List[Dict[str, Any]] = []
    for item in read_jsonl(req_path):
        if not isinstance(item.get("model"), str) or not isinstance(item.get("ended_at"), str):
            continue
        if args.model and item["model"] != args.model:
            continue
        # Old rows can have missing measurements. Keep unknown values as
        # unknown; malformed numeric data is not a real token/power sample.
        output = number(item.get("output_tokens"), True)
        if output is None or not output.is_integer():
            continue
        for key in ("prompt_tokens", "cached_tokens", "output_tokens"):
            value = number(item.get(key), True)
            item[key] = int(value) if value is not None and value.is_integer() else None
        for key in ("decode_tok_s", "end_to_end_tok_s", "mtp_accept_pct", "tok_per_cycle",
                    "moe_hit_rate_pct", "avg_system_watts", "avg_gpu_watts", "joules_per_output_token",
                    "cache_hit_pct", "prefill_seconds", "decode_seconds"):
            item[key] = number(item.get(key), True)
        if (item["cached_tokens"] is not None and item["prompt_tokens"] is not None
                and item["cached_tokens"] > item["prompt_tokens"]):
            item["cached_tokens"] = item["cache_hit_pct"] = None
        rows.append(item)
    rows.sort(key=lambda row: (number(row.get("ended_ts")) or 0, str(row.get("record_id", ""))))
    if not rows:
        print("No matching requests recorded yet.")
        return 0

    if args.csv:
        write_csv(Path(args.csv).expanduser(), rows)

    dec_speeds = [float(r["decode_tok_s"]) for r in rows if isinstance(r.get("decode_tok_s"), (int, float)) and r["decode_tok_s"] > 0]
    e2e_speeds = [float(r["end_to_end_tok_s"]) for r in rows if isinstance(r.get("end_to_end_tok_s"), (int, float)) and r["end_to_end_tok_s"] > 0]
    mtp_acc = [float(r["mtp_accept_pct"]) for r in rows if isinstance(r.get("mtp_accept_pct"), (int, float))]
    tok_cyc = [float(r["tok_per_cycle"]) for r in rows if isinstance(r.get("tok_per_cycle"), (int, float))]
    moe_hit = [float(r["moe_hit_rate_pct"]) for r in rows if isinstance(r.get("moe_hit_rate_pct"), (int, float))]
    sys_w = [float(r["avg_system_watts"]) for r in rows if isinstance(r.get("avg_system_watts"), (int, float))]
    gpu_w = [float(r["avg_gpu_watts"]) for r in rows if isinstance(r.get("avg_gpu_watts"), (int, float))]
    j_tok = [float(r["joules_per_output_token"]) for r in rows if r.get("power_scope") == "system_window"
             and isinstance(r.get("joules_per_output_token"), (int, float))]

    tot_prompt = sum(int(r.get("prompt_tokens") or 0) for r in rows)
    tot_cached = sum(int(r.get("cached_tokens") or 0) for r in rows)
    tot_out = sum(int(r.get("output_tokens") or 0) for r in rows)
    comparable = [r for r in rows if r["prompt_tokens"] and r["cached_tokens"] is not None
                  and r["cached_tokens"] <= r["prompt_tokens"]]
    known_prompt = sum(r["prompt_tokens"] for r in comparable)
    cache_pct = (100.0 * sum(r["cached_tokens"] for r in comparable) / known_prompt) if known_prompt else None
    cache_display = f"{cache_pct:.1f}%" if cache_pct is not None else "unknown"

    print(f"oMLX Real-World Metrics ({req_path})")
    print(f"  Requests: {len(rows)} | Prompt: {tot_prompt:,} tok (cached {tot_cached:,}, {cache_display}) | Output: {tot_out:,} tok")
    if dec_speeds:
        print(f"  Decode tok/s:  mean={statistics.mean(dec_speeds):.2f}  p50={_pct(dec_speeds, 0.5):.2f}  p90={_pct(dec_speeds, 0.9):.2f}  max={max(dec_speeds):.2f}")
    if e2e_speeds:
        print(f"  End2End tok/s: mean={statistics.mean(e2e_speeds):.2f}  p50={_pct(e2e_speeds, 0.5):.2f}  max={max(e2e_speeds):.2f}")
    if mtp_acc or moe_hit:
        print(
            f"  MTP & MoE:     accept={_fmt(statistics.mean(mtp_acc) if mtp_acc else None, '%')}  "
            f"tok/cycle={_fmt(statistics.mean(tok_cyc) if tok_cyc else None)}  "
            f"MoE hit={_fmt(statistics.mean(moe_hit) if moe_hit else None, '%')}"
        )
    if sys_w or gpu_w:
        print(
            f"  Power (W):     system avg={_fmt(statistics.mean(sys_w) if sys_w else None, 'W')} (max {_fmt(max(sys_w) if sys_w else None, 'W')})  "
            f"GPU avg={_fmt(statistics.mean(gpu_w) if gpu_w else None, 'W')}  "
            f"system-window J/tok={_fmt(statistics.mean(j_tok) if j_tok else None)}"
        )

    buckets = [
        ("<2k", 0, 2048),
        ("2k-8k", 2048, 8192),
        ("8k-32k", 8192, 32768),
        ("32k-128k", 32768, 131072),
        ("128k+", 131072, 10**9),
    ]
    print("\n  Prompt Context Buckets:")
    print(f"  {'Bucket':<10s} {'N':>4s} {'Cache%':>7s} {'Prefill(s)':>10s} {'Decode(t/s)':>11s} {'MTP%':>6s} {'MoE%':>6s} {'SysW':>6s} {'GpuW':>6s}")
    for label, lo, hi in buckets:
        sub = [r for r in rows if isinstance(r.get("prompt_tokens"), int) and lo <= r["prompt_tokens"] < hi]
        if not sub:
            continue
        def _m(k):
            v = [float(x[k]) for x in sub if isinstance(x.get(k), (int, float))]
            return statistics.mean(v) if v else None
        print(
            f"  {label:<10s} {len(sub):4d} {_fmt(_m('cache_hit_pct')):>7s} {_fmt(_m('prefill_seconds')):>10s} "
            f"{_fmt(_m('decode_tok_s')):>11s} {_fmt(_m('mtp_accept_pct')):>6s} {_fmt(_m('moe_hit_rate_pct')):>6s} "
            f"{_fmt(_m('avg_system_watts')):>6s} {_fmt(_m('avg_gpu_watts')):>6s}"
        )

    if args.recent > 0:
        print(f"\n  Last {min(args.recent, len(rows))} Requests:")
        for r in rows[-args.recent:]:
            print(
                f"  {r['ended_at'][11:19]} prompt={str(r['prompt_tokens']) if r['prompt_tokens'] is not None else '-':>6s} (cache={str(r['cached_tokens']) if r['cached_tokens'] is not None else '-':>6s}) "
                f"out={r.get('output_tokens') or 0:>4d} prefill={_fmt(r.get('prefill_seconds'), 's'):>7s} "
                f"decode={_fmt(r.get('decode_tok_s'), ' t/s'):>10s} moe={_fmt(r.get('moe_hit_rate_pct'), '%'):>6s} "
                f"sys={_fmt(r.get('avg_system_watts'), 'W'):>7s} gpu={_fmt(r.get('avg_gpu_watts'), 'W'):>7s}"
            )
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="oMLX real-world speed & Apple Silicon power telemetry")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_rec = sub.add_parser("record", help="Record hardware power + oMLX log metrics")
    p_rec.add_argument("--url", default="http://127.0.0.1:8000")
    p_rec.add_argument("--log", default="")
    p_rec.add_argument("--out-dir", default=str(DEFAULT_METRICS_DIR))
    p_rec.add_argument("--session-id", default="")
    p_rec.add_argument("--interval", type=float, default=1.0)
    p_rec.add_argument("--watch-pid", type=int, default=0)
    p_rec.add_argument("--follow-all", action="store_true")
    p_rec.add_argument("--no-hardware", action="store_true")

    p_ing = sub.add_parser("ingest", help="Backfill requests from existing oMLX log file(s)")
    p_ing.add_argument("--log", action="append", required=True)
    p_ing.add_argument("--out-dir", default=str(DEFAULT_METRICS_DIR))

    p_sum = sub.add_parser("summary", help="Print real-world speed & power summary")
    p_sum.add_argument("--out-dir", default=str(DEFAULT_METRICS_DIR))
    p_sum.add_argument("--model", default="")
    p_sum.add_argument("--csv", default="")
    p_sum.add_argument("--recent", type=int, default=8)

    args = ap.parse_args()
    if args.cmd == "record":
        return cmd_record(args)
    if args.cmd == "ingest":
        return cmd_ingest(args)
    if args.cmd == "summary":
        return cmd_summary(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
