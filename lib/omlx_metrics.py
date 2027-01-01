"""Pure oMLX logfile attribution and observed system-power window metrics."""
from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime
from typing import Any, Dict, List, Optional

SCHEMA_VERSION = 1
MAX_PENDING_EVENTS = 2048
MAX_EVENT_AGE_SECONDS = 24 * 3600
MAX_SAMPLE_GAP_SECONDS = 2.5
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
    # Logs are local wall times. datetime.timestamp resolves the offset on
    # THAT date (including DST), not a fixed offset copied from today's date.
    return datetime.strptime(f"{date_part}.{ms_part}000", "%Y-%m-%d %H:%M:%S.%f").timestamp()


def iso_from_epoch(ts: float) -> str:
    return datetime.fromtimestamp(ts).astimezone().isoformat(timespec="milliseconds")


def number(value: Any, nonnegative: bool = False) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        value = float(value)
    except (OverflowError, ValueError):
        return None
    return value if math.isfinite(value) and (not nonnegative or value >= 0) else None


def metric(token: Any) -> float:
    value = number(float(token), True)
    if value is None:
        raise ValueError("invalid metric")
    return value


def count(token):
    value = int(token)
    if not 0 <= value <= 10**12:
        raise ValueError("invalid log count")
    return value


def identity_text(value, limit=512):
    if not isinstance(value, str) or not value or len(value) > limit or any(ord(c) < 32 for c in value):
        raise ValueError("invalid log identity")
    return value


def merge_samples(samples: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    # A point can be present both in the live cache and on disk. Conflicting
    # measurements at the same timestamp are unknown, not extra observations.
    rows: Dict[float, Dict[str, Any]] = {}
    conflicts: Dict[float, set] = {}
    for sample in samples:
        if not isinstance(sample, dict):
            continue
        ts = number(sample.get("ts"))
        if ts is None:
            continue
        row = rows.setdefault(ts, {"ts": ts})
        rejected = conflicts.setdefault(ts, set())
        for key, value in sample.items():
            if key == "ts" or value is None or key in rejected:
                continue
            if key in row and row[key] != value:
                row.pop(key)
                rejected.add(key)
            else:
                row[key] = value
    return [rows[ts] for ts in sorted(rows)]


def _power_window(rows, key, start, end):
    """Integrate adjacent observed points; never extrapolate over gaps."""
    if start is None or end is None or end <= start:
        return None, None, 0.0, None
    nonnegative = not key.endswith("_temp_c")
    observed = [number(row.get(key), nonnegative) for row in rows
                if start <= row["ts"] <= end]
    peak = max((v for v in observed if v is not None), default=None)
    covered = energy = 0.0
    for left, right in zip(rows, rows[1:]):
        lo, hi = left["ts"], right["ts"]
        gap = hi - lo
        # New samples identify their requested period. Legacy files use 1s.
        periods = [number(row.get("sample_interval_s"), True) for row in (left, right)]
        period = max([1.0] + [min(60.0, p) for p in periods if p is not None])
        if gap <= 0 or gap > MAX_SAMPLE_GAP_SECONDS * period:
            continue
        a, b = max(start, lo), min(end, hi)
        v0, v1 = number(left.get(key), nonnegative), number(right.get(key), nonnegative)
        if b <= a or v0 is None or v1 is None:
            continue
        va = v0 + (v1 - v0) * ((a - lo) / gap)
        vb = v0 + (v1 - v0) * ((b - lo) / gap)
        energy += (va + vb) * (b - a) / 2
        covered += b - a
        peak = max(va, vb, peak if peak is not None else va)
    # Only fully observed windows get total joules. Partial average coverage
    # stays explicit and must not masquerade as a whole-request measurement.
    total = round(energy, 2) if covered > 0 and covered >= end - start - 0.002 else None
    return (round(energy / covered, 2) if covered > 0 else None,
            round(peak, 2) if peak is not None else None, round(covered, 3), total)


def align_power(samples: List[Dict[str, Any]], start_ts: float, decode_ts: Optional[float], end_ts: float,
                request_seconds: float, decode_seconds: Optional[float], output_tokens: int) -> Dict[str, Any]:
    rows = merge_samples(samples)
    if number(start_ts) is None or number(end_ts) is None or end_ts <= start_ts:
        return {"power_samples": 0, "power_scope": "system_window"}
    # Keep enough neighboring points to bracket each phase. The integrator
    # itself clips intervals and ignores unobserved gaps.
    window = [r for r in rows if start_ts - 150 <= r["ts"] <= end_ts + 150]
    decode_end = None
    if number(decode_ts) is not None and start_ts <= decode_ts <= end_ts:
        decode_end = min(end_ts, decode_ts + decode_seconds) if number(decode_seconds, True) else None
    else:
        decode_ts = None

    def whole(key):
        return _power_window(window, key, start_ts, end_ts)

    def prefill(key):
        return _power_window(window, key, start_ts, decode_ts)

    def decode(key):
        return _power_window(window, key, decode_ts, decode_end)

    sys_avg, sys_peak, sys_covered, req_j = whole("system_watts")
    gpu_avg, gpu_peak, gpu_covered, _ = whole("gpu_watts")
    pre_sys, _, pre_covered, _ = prefill("system_watts")
    dec_sys, _, dec_covered, dec_j = decode("system_watts")
    pre_gpu, _, _, _ = prefill("gpu_watts")
    dec_gpu, _, dec_gpu_covered, _ = decode("gpu_watts")
    return {
        "power_samples": sum(start_ts - 0.5 <= r["ts"] <= end_ts + 0.5 for r in window),
        "power_scope": "system_window",
        "system_power_coverage_seconds": sys_covered,
        "gpu_power_coverage_seconds": gpu_covered,
        "prefill_power_coverage_seconds": pre_covered,
        "decode_power_coverage_seconds": dec_covered,
        "decode_gpu_coverage_seconds": dec_gpu_covered,
        "avg_system_watts": sys_avg, "max_system_watts": sys_peak,
        "prefill_avg_system_watts": pre_sys, "decode_avg_system_watts": dec_sys,
        "avg_gpu_watts": gpu_avg, "max_gpu_watts": gpu_peak,
        "prefill_avg_gpu_watts": pre_gpu, "decode_avg_gpu_watts": dec_gpu,
        "avg_mem_vr_watts": whole("mem_vr_watts")[0],
        "avg_cpu_rail_watts": whole("cpu_rail_watts")[0],
        "avg_gpu_active_pct": whole("gpu_active_pct")[0],
        "max_cpu_temp_c": whole("cpu_temp_c")[1],
        "max_gpu_temp_c": whole("gpu_temp_c")[1],
        "max_model_memory_gb": whole("model_memory_gb")[1],
        "max_swap_used_mb": whole("swap_used_mb")[1],
        "request_energy_joules": req_j,
        "request_energy_wh": round(req_j / 3600.0, 5) if req_j is not None else None,
        "decode_energy_joules": dec_j,
        "joules_per_output_token": round(req_j / output_tokens, 3) if req_j is not None and output_tokens > 0 else None,
        "decode_joules_per_token": round(dec_j / output_tokens, 3) if dec_j is not None and output_tokens > 0 else None,
    }


class OmlxLogParser:
    """Associate only matching, unambiguous pending events from one log."""

    def __init__(self, source_log: str = "") -> None:
        self.source_log = source_log
        self._serial = 0
        self._cache: Dict[str, Dict[str, Any]] = {}
        self._mtp_start: Dict[int, Dict[str, Any]] = {}
        self._mtp_end: Dict[int, Dict[str, Any]] = {}
        self._moe: Dict[str, Dict[str, Any]] = {}

    def _tables(self):
        return self._cache, self._mtp_start, self._mtp_end, self._moe

    def _prune(self, ts):
        for table in self._tables():
            for key in list(table):
                if table[key]["ts"] < ts - MAX_EVENT_AGE_SECONDS:
                    del table[key]

    @staticmethod
    def _remember(table, key, row):
        previous = table.get(key)
        if previous is not None and previous != row:
            # Conflicting reuse before a completion cannot be attributed.
            row = {"ts": row["ts"], "ambiguous": True}
        table[key] = row
        if len(table) > MAX_PENDING_EVENTS:
            del table[next(iter(table))]

    @staticmethod
    def _select(table, predicate):
        candidates = [(key, row) for key, row in table.items()
                      if not row.get("ambiguous") and predicate(row)]
        for key, _ in candidates:
            del table[key]
        return (candidates[0][1] if len(candidates) == 1 else None,
                [key for key, _ in candidates])

    def feed_line(self, line: str, cursor: Optional[str] = None) -> Optional[Dict[str, Any]]:
        self._serial += 1
        try:
            return self._feed(line, cursor)
        except (ValueError, TypeError, OverflowError, OSError):
            # An invalid line cannot poison the recorder or fabricate metrics.
            return None

    def _feed(self, line, cursor):
        ts_m = TS_RE.match(line)
        if not ts_m:
            return None
        ts = parse_log_ts(ts_m[1], ts_m[2])
        self._prune(ts)
        m = CACHE_RESTORE_RE.search(line)
        if m:
            request_id = identity_text(m[1])
            self._remember(self._cache, request_id, {
                "ts": ts, "request_id": request_id, "cache_source": identity_text(m[2], 128),
                "cached_tokens": count(m[3]), "suffix_tokens": count(m[4]),
                "cache_lookup_ms": metric(m[6]) if m[6] else None,
                "cache_reconstruct_ms": metric(m[7]) if m[7] else None,
            })
            return None
        m = MTP_START_RE.search(line)
        if m:
            self._remember(self._mtp_start, count(m[1]), {"ts": ts, "uid": count(m[1]), "primed_tokens": count(m[2])})
            return None
        m = MTP_END_RE.search(line)
        if m:
            uid, accepted, drafted, pct = count(m[1]), count(m[6]), count(m[7]), metric(m[8])
            if accepted > drafted or pct > 100:
                self._mtp_end.pop(uid, None)
                self._mtp_start.pop(uid, None)
                return None
            self._remember(self._mtp_end, uid, {
                "ts": ts, "uid": uid, "finish_reason": identity_text(m[2], 128), "mtp_tokens": count(m[3]),
                "mtp_cycles": count(m[4]), "tok_per_cycle": metric(m[5]),
                "mtp_accepted": accepted, "mtp_drafted": drafted, "mtp_accept_pct": pct,
                "backbone_ms": metric(m[12]), "mtp_ms": metric(m[13]),
                "sample_ms": metric(m[14]), "cache_ms": metric(m[15]),
            })
            return None
        m = MOE_OFFLOAD_RE.search(line)
        if m:
            rate = metric(m[2])
            if rate > 100:
                self._moe.pop(m[1], None)
                return None
            request_id = identity_text(m[1])
            self._remember(self._moe, request_id, {
                "ts": ts, "request_id": request_id, "moe_hit_rate_pct": rate,
                "moe_hits": count(m[3]), "moe_misses": count(m[4]),
                "moe_fetched_mb": metric(m[5]), "prompt_tokens": count(m[6]),
                "output_tokens": count(m[7]),
            })
            return None
        m = REQ_DONE_RE.search(line)
        if not m:
            return None
        api = "anthropic" if m[1].startswith("Anthropic") else "openai"
        model, output = identity_text(m[2].strip()), count(m[3])
        duration, reported = metric(m[4]), metric(m[5])
        if not model or duration > 31 * 86400:
            return None
        start = ts - duration
        prompt = count(m[6]) if m[6] else None

        def near_end(event):
            return max(start - 2, ts - 5) <= event["ts"] <= ts + 0.001

        moe, moe_ids = self._select(self._moe, lambda e: near_end(e) and e["output_tokens"] == output
                                     and (prompt is None or prompt == e["prompt_tokens"]))
        if moe is None:
            # An ambiguous completion must not make the next request appear
            # uniquely associated just because one candidate was discarded.
            for ambiguous_id in moe_ids:
                self._cache.pop(ambiguous_id, None)
        if prompt is None and moe is not None:
            prompt = moe["prompt_tokens"]

        # Native MTP logging may count the priming token in addition to emitted
        # output. Require a unique compatible UID/end, then join only its start.
        mtp, uids = self._select(self._mtp_end, lambda e: near_end(e) and e["mtp_tokens"] in (output, output + 1))
        starts = {uid: self._mtp_start.pop(uid, None) for uid in uids}
        mtp_start = starts.get(mtp["uid"]) if mtp else None
        if (mtp_start and (mtp_start.get("ambiguous") or not start - 2 <= mtp_start["ts"] <= mtp["ts"])):
            mtp_start = None
        if prompt is None and mtp_start:
            prompt = mtp_start["primed_tokens"] + 1

        def cache_matches(event):
            return (start - 5 <= event["ts"] <= ts and prompt is not None
                    and event["cached_tokens"] <= prompt
                    and event["cached_tokens"] + event["suffix_tokens"] <= prompt)

        cache = None
        if moe:
            candidate = self._cache.pop(moe["request_id"], None)
            if candidate and not candidate.get("ambiguous") and cache_matches(candidate):
                cache = candidate
        elif not moe_ids and prompt is not None:
            cache, _ = self._select(self._cache, lambda e: cache_matches(e)
                                    and e["cached_tokens"] + e["suffix_tokens"] == prompt)

        cached = cache["cached_tokens"] if cache else None
        uncached = prompt - cached if prompt is not None and cached is not None else None
        decode_start = decode_seconds = None
        timing_source = None
        if mtp_start and mtp and 0 < mtp["ts"] - mtp_start["ts"] <= duration + 0.002:
            decode_start = mtp_start["ts"]
            decode_seconds = round(mtp["ts"] - decode_start, 3)
            timing_source = "matched_mtp"
        elif reported > 0 and output > 0 and output / reported <= duration + 0.002:
            decode_seconds = round(output / reported, 3)
            decode_start = ts - decode_seconds
            timing_source = "reported_rate_estimate"
        prefill = round(max(0.0, duration - decode_seconds), 3) if decode_seconds is not None else None
        # Inference end event identity is independent of cache availability.
        # Physical log coordinates allow rotation/re-ingest dedup while
        # distinguishing two completions that happen in the same millisecond.
        coordinate = cursor if cursor is not None else f"{self.source_log}:{self._serial}"
        record_id = hashlib.sha256((coordinate + "\0" + line.rstrip("\r\n")).encode("utf-8", "replace")).hexdigest()
        request_id = (moe and moe["request_id"]) or (cache and cache["request_id"]) or "req-" + record_id[:24]
        return {
            "schema": SCHEMA_VERSION, "record_id": record_id, "request_id": request_id,
            "api": api, "model": model, "source_log": self.source_log,
            "started_at": iso_from_epoch(start), "ended_at": iso_from_epoch(ts),
            "decode_started_at": iso_from_epoch(decode_start) if decode_start is not None else None,
            "started_ts": round(start, 3), "ended_ts": round(ts, 3),
            "decode_started_ts": round(decode_start, 3) if decode_start is not None else None,
            "prompt_tokens": prompt, "cached_tokens": cached, "uncached_prompt_tokens": uncached,
            "cache_hit_pct": round(100.0 * cached / prompt, 1) if prompt and cached is not None else None,
            "cache_source": cache["cache_source"] if cache else None,
            "cache_lookup_ms": cache["cache_lookup_ms"] if cache else None,
            "cache_reconstruct_ms": cache["cache_reconstruct_ms"] if cache else None,
            "output_tokens": output, "request_seconds": round(duration, 3),
            "prefill_seconds": prefill, "decode_seconds": decode_seconds,
            "timing_source": timing_source, "reported_decode_tok_s": reported,
            "cache_attribution": ("request_id" if moe else "unique_prompt_window") if cache else None,
            "mtp_attribution": "unique_output_window" if mtp else None,
            "moe_attribution": "unique_output_window" if moe else None,
            "decode_tok_s": round(output / decode_seconds, 2) if decode_seconds and output else reported,
            "end_to_end_tok_s": round(output / duration, 2) if duration else None,
            "effective_prefill_tok_s": round(prompt / prefill, 1) if prompt and prefill and prefill > 0.01 else None,
            "uncached_prefill_tok_s": round(uncached / prefill, 1) if uncached is not None and uncached > 0 and prefill and prefill > 0.01 else None,
            **{k: mtp.get(k) if mtp else None for k in (
                "finish_reason", "mtp_cycles", "tok_per_cycle", "mtp_accept_pct", "mtp_accepted",
                "mtp_drafted", "backbone_ms", "mtp_ms")},
            **{k: moe.get(k) if moe else None for k in (
                "moe_hit_rate_pct", "moe_hits", "moe_misses", "moe_fetched_mb")},
        }
