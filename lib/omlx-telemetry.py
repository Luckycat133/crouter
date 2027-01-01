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
import csv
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
import urllib.request
from ctypes import POINTER, Structure, c_char_p, c_int32, c_int64, c_size_t, c_uint8, c_uint16, c_uint32, c_void_p
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCHEMA_VERSION = 1
DEFAULT_METRICS_DIR = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state"))) / "crouter/omlx-metrics"

TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),(\d{3})\s+-\s+")
CACHE_RESTORE_RE = re.compile(
    r"Prefix cache restore for ([^:]+):\s+source=(\S+)\s+cached=(\d+)\s+suffix=(\d+)\s+blocks=(\d+)"
    r"(?:\s+lookup=([\d.]+)ms)?(?:\s+reconstruct=([\d.]+)ms)?"
)
MTP_START_RE = re.compile(r"MTP path activated for uid=(\d+)\s+\(.*?primed=(\d+)\)")
MTP_END_RE = re.compile(
    r"MTP\[(\d+)\]\s+finish=(\S+)\s+tokens=(\d+)\s+cycles=(\d+)\s+tok/cycle=([\d.]+)\s+"
    r"accept=(\d+)/(\d+)\s+\(([\d.]+)%\).*?"
    r"(?:copy=(\d+)/(\d+)\s+in\s+(\d+)\s+)?"
    r"timing\[backbone=([\d.]+)ms\s+mtp=([\d.]+)ms\s+sample=([\d.]+)ms\s+cache=([\d.]+)ms\]"
)
MOE_OFFLOAD_RE = re.compile(
    r"MoE offload:\s+request=(\S+)\s+hit_rate=([\d.]+)%\s+hits=(\d+)\s+misses=(\d+)\s+"
    r"fetched=([\d.]+)\s+MB\s+prompt=(\d+)\s+output=(\d+)"
)
REQ_DONE_RE = re.compile(
    r"(Anthropic message|Chat completion):\s+model=([^,]+),\s+(\d+)\s+tokens\s+in\s+([\d.]+)s\s+\(([\d.]+)\s+tok/s\)"
    r"(?:,\s+prompt:\s+(\d+))?"
)


def local_tz():
    return datetime.now().astimezone().tzinfo


def parse_log_ts(date_part: str, ms_part: str) -> float:
    dt = datetime.strptime(f"{date_part}.{ms_part}000", "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=local_tz())
    return dt.timestamp()


def iso_from_epoch(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=local_tz()).isoformat(timespec="milliseconds")


def atomic_append_jsonl(path: Path, record: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    line = (json.dumps(record, ensure_ascii=False) + "\n").encode("utf-8")
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, line)
    finally:
        os.close(fd)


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
            try:
                req = urllib.request.Request(health_url, headers={"Accept": "application/json"})
                with urllib.request.urlopen(req, timeout=1.5) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
                rec["omlx_pid"] = body.get("pid")
                rec["omlx_status"] = body.get("status")
                pool = body.get("engine_pool") or {}
                if isinstance(pool.get("current_model_memory"), (int, float)):
                    rec["model_memory_gb"] = round(pool["current_model_memory"] / 1e9, 2)
            except Exception:
                pass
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


def align_power(samples: List[Dict[str, Any]], start_ts: float, decode_ts: Optional[float], end_ts: float,
                request_seconds: float, decode_seconds: Optional[float], output_tokens: int) -> Dict[str, Any]:
    window = [s for s in samples if (start_ts - 0.5) <= float(s.get("ts", 0)) <= (end_ts + 0.5)]
    if not window:
        return {"power_samples": 0}

    def avg(rows: List[Dict[str, Any]], key: str) -> Optional[float]:
        vals = [float(r[key]) for r in rows if isinstance(r.get(key), (int, float))]
        return round(sum(vals) / len(vals), 2) if vals else None

    def peak(rows: List[Dict[str, Any]], key: str) -> Optional[float]:
        vals = [float(r[key]) for r in rows if isinstance(r.get(key), (int, float))]
        return round(max(vals), 2) if vals else None

    prefill_win = [s for s in window if decode_ts is not None and float(s["ts"]) < decode_ts]
    decode_win = [s for s in window if decode_ts is not None and float(s["ts"]) >= decode_ts]

    avg_sys = avg(window, "system_watts")
    avg_gpu = avg(window, "gpu_watts")
    dec_sys = avg(decode_win, "system_watts") if decode_win else avg_sys
    dec_gpu = avg(decode_win, "gpu_watts") if decode_win else avg_gpu

    req_j = round(avg_sys * request_seconds, 2) if (avg_sys is not None and request_seconds > 0) else None
    req_wh = round(req_j / 3600.0, 5) if req_j is not None else None
    dec_j = round(dec_sys * decode_seconds, 2) if (dec_sys is not None and decode_seconds and decode_seconds > 0) else None
    j_per_tok = round(req_j / output_tokens, 3) if (req_j is not None and output_tokens > 0) else None
    dec_j_per_tok = round(dec_j / output_tokens, 3) if (dec_j is not None and output_tokens > 0) else None

    return {
        "power_samples": len(window),
        "avg_system_watts": avg_sys,
        "max_system_watts": peak(window, "system_watts"),
        "prefill_avg_system_watts": avg(prefill_win, "system_watts"),
        "decode_avg_system_watts": dec_sys,
        "avg_gpu_watts": avg_gpu,
        "max_gpu_watts": peak(window, "gpu_watts"),
        "prefill_avg_gpu_watts": avg(prefill_win, "gpu_watts"),
        "decode_avg_gpu_watts": dec_gpu,
        "avg_mem_vr_watts": avg(window, "mem_vr_watts"),
        "avg_cpu_rail_watts": avg(window, "cpu_rail_watts"),
        "avg_gpu_active_pct": avg(window, "gpu_active_pct"),
        "max_cpu_temp_c": peak(window, "cpu_temp_c"),
        "max_gpu_temp_c": peak(window, "gpu_temp_c"),
        "max_model_memory_gb": peak(window, "model_memory_gb"),
        "max_swap_used_mb": peak(window, "swap_used_mb"),
        "request_energy_joules": req_j,
        "request_energy_wh": req_wh,
        "decode_energy_joules": dec_j,
        "joules_per_output_token": j_per_tok,
        "decode_joules_per_token": dec_j_per_tok,
    }


class OmlxLogParser:
    """Incrementally parses oMLX INFO log lines into structured request records."""

    def __init__(self, source_log: str = "") -> None:
        self.source_log = source_log
        self._pending_cache: Optional[Dict[str, Any]] = None
        self._pending_mtp_start: Optional[Dict[str, Any]] = None
        self._pending_mtp_end: Optional[Dict[str, Any]] = None
        self._pending_moe: Optional[Dict[str, Any]] = None

    def feed_line(self, line: str) -> Optional[Dict[str, Any]]:
        ts_m = TS_RE.match(line)
        if not ts_m:
            return None
        ts = parse_log_ts(ts_m[1], ts_m[2])

        m = CACHE_RESTORE_RE.search(line)
        if m:
            self._pending_cache = {
                "ts": ts,
                "request_id": m[1],
                "cache_source": m[2],
                "cached_tokens": int(m[3]),
                "suffix_tokens": int(m[4]),
                "cache_blocks": int(m[5]),
                "cache_lookup_ms": float(m[6]) if m[6] else None,
                "cache_reconstruct_ms": float(m[7]) if m[7] else None,
            }
            return None

        m = MTP_START_RE.search(line)
        if m:
            self._pending_mtp_start = {"ts": ts, "uid": int(m[1]), "primed_tokens": int(m[2])}
            return None

        m = MTP_END_RE.search(line)
        if m:
            self._pending_mtp_end = {
                "ts": ts,
                "uid": int(m[1]),
                "finish_reason": m[2],
                "mtp_tokens": int(m[3]),
                "mtp_cycles": int(m[4]),
                "tok_per_cycle": float(m[5]),
                "mtp_accepted": int(m[6]),
                "mtp_drafted": int(m[7]),
                "mtp_accept_pct": float(m[8]),
                "sam_copy_accepted": int(m[9]) if m[9] else None,
                "sam_copy_proposed": int(m[10]) if m[10] else None,
                "backbone_ms": float(m[12]),
                "mtp_ms": float(m[13]),
                "sample_ms": float(m[14]),
                "cache_ms": float(m[15]),
            }
            return None

        m = MOE_OFFLOAD_RE.search(line)
        if m:
            self._pending_moe = {
                "ts": ts,
                "request_id": m[1],
                "moe_hit_rate_pct": float(m[2]),
                "moe_hits": int(m[3]),
                "moe_misses": int(m[4]),
                "moe_fetched_mb": float(m[5]),
                "prompt_tokens": int(m[6]),
                "output_tokens": int(m[7]),
            }
            return None

        m = REQ_DONE_RE.search(line)
        if not m:
            return None

        api_kind = "anthropic" if m[1].startswith("Anthropic") else "openai"
        model = m[2].strip()
        output_tokens = int(m[3])
        request_seconds = float(m[4])
        reported_decode_tok_s = float(m[5])
        started_ts = ts - request_seconds

        moe = self._pending_moe if (self._pending_moe and abs(ts - self._pending_moe["ts"]) <= 5.0) else None
        mtp_end = self._pending_mtp_end if (self._pending_mtp_end and abs(ts - self._pending_mtp_end["ts"]) <= 5.0) else None
        mtp_start = None
        if self._pending_mtp_start and self._pending_mtp_start["ts"] >= started_ts - 2.0:
            if mtp_end is None or self._pending_mtp_start["uid"] == mtp_end["uid"]:
                mtp_start = self._pending_mtp_start
        cache = None
        if self._pending_cache and self._pending_cache["ts"] >= started_ts - 5.0:
            if moe is None or self._pending_cache["request_id"] == moe["request_id"]:
                cache = self._pending_cache

        prompt_tokens = int(m[6]) if m[6] else (moe["prompt_tokens"] if moe else (mtp_start["primed_tokens"] + 1 if mtp_start else None))
        cached_tokens = cache["cached_tokens"] if cache else 0
        uncached_prompt_tokens = (prompt_tokens - cached_tokens) if prompt_tokens is not None else None

        decode_started_ts = mtp_start["ts"] if mtp_start else None
        if mtp_start and mtp_end and mtp_end["ts"] > mtp_start["ts"]:
            decode_seconds = round(mtp_end["ts"] - mtp_start["ts"], 3)
        elif reported_decode_tok_s > 0 and output_tokens > 0:
            decode_seconds = round(output_tokens / reported_decode_tok_s, 3)
        else:
            decode_seconds = None

        prefill_seconds = round(max(0.0, request_seconds - decode_seconds), 3) if decode_seconds is not None else None
        if decode_started_ts is None and prefill_seconds is not None:
            decode_started_ts = started_ts + prefill_seconds

        decode_tok_s = round(output_tokens / decode_seconds, 2) if (decode_seconds and decode_seconds > 0 and output_tokens > 0) else reported_decode_tok_s
        end_to_end_tok_s = round(output_tokens / request_seconds, 2) if (request_seconds > 0 and output_tokens > 0) else 0.0
        effective_prefill_tok_s = round(prompt_tokens / prefill_seconds, 1) if (prompt_tokens and prefill_seconds and prefill_seconds > 0.01) else None
        uncached_prefill_tok_s = round(uncached_prompt_tokens / prefill_seconds, 1) if (uncached_prompt_tokens is not None and uncached_prompt_tokens > 0 and prefill_seconds and prefill_seconds > 0.01) else None
        cache_hit_pct = round(100.0 * cached_tokens / prompt_tokens, 1) if (prompt_tokens and prompt_tokens > 0) else 0.0

        req_id = (moe and moe["request_id"]) or (cache and cache["request_id"]) or f"req-{int(ts * 1000)}-{output_tokens}"

        record: Dict[str, Any] = {
            "schema": SCHEMA_VERSION,
            "request_id": req_id,
            "api": api_kind,
            "model": model,
            "started_at": iso_from_epoch(started_ts),
            "decode_started_at": iso_from_epoch(decode_started_ts) if decode_started_ts else None,
            "ended_at": iso_from_epoch(ts),
            "started_ts": round(started_ts, 3),
            "decode_started_ts": round(decode_started_ts, 3) if decode_started_ts else None,
            "ended_ts": round(ts, 3),
            "prompt_tokens": prompt_tokens,
            "cached_tokens": cached_tokens,
            "uncached_prompt_tokens": uncached_prompt_tokens,
            "cache_hit_pct": cache_hit_pct,
            "cache_source": cache["cache_source"] if cache else None,
            "cache_lookup_ms": cache["cache_lookup_ms"] if cache else None,
            "cache_reconstruct_ms": cache["cache_reconstruct_ms"] if cache else None,
            "output_tokens": output_tokens,
            "request_seconds": round(request_seconds, 3),
            "prefill_seconds": prefill_seconds,
            "decode_seconds": decode_seconds,
            "reported_decode_tok_s": reported_decode_tok_s,
            "decode_tok_s": decode_tok_s,
            "end_to_end_tok_s": end_to_end_tok_s,
            "effective_prefill_tok_s": effective_prefill_tok_s,
            "uncached_prefill_tok_s": uncached_prefill_tok_s,
            "finish_reason": mtp_end["finish_reason"] if mtp_end else None,
            "mtp_cycles": mtp_end["mtp_cycles"] if mtp_end else None,
            "tok_per_cycle": mtp_end["tok_per_cycle"] if mtp_end else None,
            "mtp_accept_pct": mtp_end["mtp_accept_pct"] if mtp_end else None,
            "mtp_accepted": mtp_end["mtp_accepted"] if mtp_end else None,
            "mtp_drafted": mtp_end["mtp_drafted"] if mtp_end else None,
            "backbone_ms": mtp_end["backbone_ms"] if mtp_end else None,
            "mtp_ms": mtp_end["mtp_ms"] if mtp_end else None,
            "moe_hit_rate_pct": moe["moe_hit_rate_pct"] if moe else None,
            "moe_hits": moe["moe_hits"] if moe else None,
            "moe_misses": moe["moe_misses"] if moe else None,
            "moe_fetched_mb": moe["moe_fetched_mb"] if moe else None,
            "source_log": self.source_log,
        }

        self._pending_cache = None
        self._pending_mtp_start = None
        self._pending_mtp_end = None
        self._pending_moe = None
        return record


def load_samples_for_range(out_dir: Path, start_ts: float, end_ts: float) -> List[Dict[str, Any]]:
    days = set()
    cur = datetime.fromtimestamp(start_ts, tz=local_tz()).date()
    end_d = datetime.fromtimestamp(end_ts, tz=local_tz()).date()
    while cur <= end_d:
        days.add(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    rows: List[Dict[str, Any]] = []
    for day in sorted(days):
        p = out_dir / f"samples-{day}.jsonl"
        if not p.exists():
            continue
        with p.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                try:
                    item = json.loads(line)
                    t = float(item.get("ts", 0))
                    if (start_ts - 1.0) <= t <= (end_ts + 1.0):
                        rows.append(item)
                except Exception:
                    continue
    return rows


def commit_request(out_dir: Path, record: Dict[str, Any], recent_samples: Optional[List[Dict[str, Any]]] = None) -> bool:
    out_dir.mkdir(parents=True, exist_ok=True)
    lock_path = out_dir / "requests.lock"
    seen_path = out_dir / "seen_requests.json"
    req_path = out_dir / "requests.jsonl"

    with lock_path.open("a+") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            seen: Dict[str, float] = {}
            if seen_path.exists():
                try:
                    seen = json.loads(seen_path.read_text(encoding="utf-8"))
                except Exception:
                    seen = {}
            key = str(record["request_id"])
            if key in seen:
                return False

            samples = recent_samples if recent_samples is not None else load_samples_for_range(
                out_dir, float(record["started_ts"]), float(record["ended_ts"])
            )
            if not samples:
                samples = load_samples_for_range(out_dir, float(record["started_ts"]), float(record["ended_ts"]))
            power = align_power(
                samples,
                float(record["started_ts"]),
                record.get("decode_started_ts"),
                float(record["ended_ts"]),
                float(record["request_seconds"]),
                record.get("decode_seconds"),
                int(record["output_tokens"] or 0),
            )
            record.update(power)
            dec_tok_s = record.get("decode_tok_s")
            dec_sys_w = record.get("decode_avg_system_watts")
            dec_gpu_w = record.get("decode_avg_gpu_watts")
            record["decode_tok_per_system_watt"] = round(dec_tok_s / dec_sys_w, 4) if (dec_tok_s and dec_sys_w and dec_sys_w > 0) else None
            record["decode_tok_per_gpu_watt"] = round(dec_tok_s / dec_gpu_w, 4) if (dec_tok_s and dec_gpu_w and dec_gpu_w > 0) else None

            atomic_append_jsonl(req_path, record)
            seen[key] = float(record["ended_ts"])
            if len(seen) > 10000:
                keep = sorted(seen.items(), key=lambda kv: kv[1])[-5000:]
                seen = dict(keep)
            tmp = seen_path.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(seen), encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(seen_path)
            return True
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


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


def cmd_record(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).expanduser()
    out_dir.mkdir(parents=True, exist_ok=True)
    stop_flag = {"stop": False}

    def _on_sig(_signum, _frame):
        stop_flag["stop"] = True

    signal.signal(signal.SIGTERM, _on_sig)
    signal.signal(signal.SIGINT, _on_sig)

    hw_lock_fd = None
    probe: Optional[AppleHardwareProbe] = None
    if not args.no_hardware:
        hw_lock_path = out_dir / "hardware.lock"
        hw_lock_fd = open(hw_lock_path, "a+")
        try:
            fcntl.flock(hw_lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            probe = AppleHardwareProbe()
        except BlockingIOError:
            # Another recorder already owns 1s hardware sampling; we still tail logs!
            hw_lock_fd.close()
            hw_lock_fd = None

    # Track open log tails: path -> (file_handle, inode, parser)
    tails: Dict[Path, Tuple[Any, int, OmlxLogParser]] = {}
    recent_samples: List[Dict[str, Any]] = []
    session_started = time.time()
    session_requests = 0

    def ensure_tail(log_path: Path, seek_end: bool = False) -> None:
        if not log_path.exists():
            return
        try:
            st = log_path.stat()
        except OSError:
            return
        cur = tails.get(log_path)
        if cur and cur[1] == st.st_ino and st.st_size >= cur[0].tell():
            return
        if cur:
            try:
                cur[0].close()
            except Exception:
                pass
        fh = log_path.open("r", encoding="utf-8", errors="replace")
        if seek_end:
            fh.seek(0, os.SEEK_END)
        tails[log_path] = (fh, st.st_ino, OmlxLogParser(source_log=str(log_path)))

    def drain_logs() -> int:
        added = 0
        for log_path, (fh, _ino, parser) in list(tails.items()):
            while True:
                line = fh.readline()
                if not line:
                    break
                rec = parser.feed_line(line)
                if rec is not None:
                    if commit_request(out_dir, rec, recent_samples if recent_samples else None):
                        added += 1
        return added

    health_url = (args.url.rstrip("/") + "/health") if args.url else "http://127.0.0.1:8000/health"
    interval = max(0.25, float(args.interval))

    try:
        while not stop_flag["stop"]:
            if args.watch_pid:
                try:
                    os.kill(int(args.watch_pid), 0)
                except ProcessLookupError:
                    break
                except PermissionError:
                    pass

            if args.follow_all:
                running = omlx_is_running()
                if not running:
                    # Drain any final lines from existing tails, then idle cheaply.
                    session_requests += drain_logs()
                    for _ in range(10):
                        if stop_flag["stop"]:
                            break
                        time.sleep(0.5)
                    continue
                for lp in discover_active_omlx_logs():
                    ensure_tail(lp, seek_end=False)
                # Drop deleted session logs
                for lp in list(tails.keys()):
                    if not lp.exists():
                        try:
                            tails[lp][0].close()
                        except Exception:
                            pass
                        del tails[lp]
            else:
                if args.log:
                    ensure_tail(Path(args.log), seek_end=False)

            if probe is not None:
                sample = probe.sample(health_url=health_url)
                day = datetime.fromtimestamp(sample["ts"], tz=local_tz()).strftime("%Y-%m-%d")
                atomic_append_jsonl(out_dir / f"samples-{day}.jsonl", sample)
                recent_samples.append(sample)
                # Keep last 15 minutes in RAM for instant zero-disk-read alignment
                cutoff = sample["ts"] - 900.0
                if len(recent_samples) > 1000:
                    recent_samples = [s for s in recent_samples if s["ts"] >= cutoff]

            session_requests += drain_logs()

            sleep_end = time.monotonic() + interval
            while not stop_flag["stop"] and time.monotonic() < sleep_end:
                time.sleep(min(0.2, max(0.01, sleep_end - time.monotonic())))
    finally:
        # Final drain so the last request before SIGTERM is never lost.
        session_requests += drain_logs()
        for fh, _ino, _parser in tails.values():
            try:
                fh.close()
            except Exception:
                pass
        if not args.follow_all and session_requests > 0:
            atomic_append_jsonl(out_dir / "sessions.jsonl", {
                "schema": SCHEMA_VERSION,
                "session_id": args.session_id or f"omlx-{int(session_started)}",
                "started_at": iso_from_epoch(session_started),
                "ended_at": iso_from_epoch(time.time()),
                "duration_seconds": round(time.time() - session_started, 2),
                "requests_recorded": session_requests,
                "source_log": args.log or "",
            })
        if probe is not None:
            probe.close()
        if hw_lock_fd is not None:
            try:
                fcntl.flock(hw_lock_fd.fileno(), fcntl.LOCK_UN)
                hw_lock_fd.close()
            except Exception:
                pass
    return 0


def cmd_ingest(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).expanduser()
    added = 0
    for log_arg in args.log:
        p = Path(log_arg).expanduser()
        if not p.exists():
            continue
        parser = OmlxLogParser(source_log=str(p))
        with p.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                rec = parser.feed_line(line)
                if rec is not None and commit_request(out_dir, rec, None):
                    added += 1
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
    with req_path.open("r", encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                item = json.loads(line)
            except Exception:
                continue
            if args.model and item.get("model") != args.model:
                continue
            rows.append(item)
    if not rows:
        print("No matching requests recorded yet.")
        return 0

    if args.csv:
        csv_path = Path(args.csv).expanduser()
        csv_path.parent.mkdir(parents=True, exist_ok=True)
        keys = list(dict.fromkeys(k for r in rows for k in r.keys()))
        tmp = csv_path.with_suffix(csv_path.suffix + ".tmp")
        with tmp.open("w", encoding="utf-8-sig", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=keys)
            w.writeheader()
            w.writerows(rows)
        tmp.replace(csv_path)

    dec_speeds = [float(r["decode_tok_s"]) for r in rows if isinstance(r.get("decode_tok_s"), (int, float)) and r["decode_tok_s"] > 0]
    e2e_speeds = [float(r["end_to_end_tok_s"]) for r in rows if isinstance(r.get("end_to_end_tok_s"), (int, float)) and r["end_to_end_tok_s"] > 0]
    mtp_acc = [float(r["mtp_accept_pct"]) for r in rows if isinstance(r.get("mtp_accept_pct"), (int, float))]
    tok_cyc = [float(r["tok_per_cycle"]) for r in rows if isinstance(r.get("tok_per_cycle"), (int, float))]
    moe_hit = [float(r["moe_hit_rate_pct"]) for r in rows if isinstance(r.get("moe_hit_rate_pct"), (int, float))]
    sys_w = [float(r["avg_system_watts"]) for r in rows if isinstance(r.get("avg_system_watts"), (int, float))]
    gpu_w = [float(r["avg_gpu_watts"]) for r in rows if isinstance(r.get("avg_gpu_watts"), (int, float))]
    j_tok = [float(r["joules_per_output_token"]) for r in rows if isinstance(r.get("joules_per_output_token"), (int, float))]

    tot_prompt = sum(int(r.get("prompt_tokens") or 0) for r in rows)
    tot_cached = sum(int(r.get("cached_tokens") or 0) for r in rows)
    tot_out = sum(int(r.get("output_tokens") or 0) for r in rows)
    cache_pct = (100.0 * tot_cached / tot_prompt) if tot_prompt > 0 else 0.0

    print(f"oMLX Real-World Metrics ({req_path})")
    print(f"  Requests: {len(rows)} | Prompt: {tot_prompt:,} tok (cached {tot_cached:,}, {cache_pct:.1f}%) | Output: {tot_out:,} tok")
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
            f"J/tok={_fmt(statistics.mean(j_tok) if j_tok else None)}"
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
                f"  {r['ended_at'][11:19]} prompt={r.get('prompt_tokens') or 0:>6d} (cache={r.get('cached_tokens') or 0:>6d}) "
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
