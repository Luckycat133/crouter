"""Pure oMLX logfile attribution and observed system-power window metrics."""
from __future__ import annotations

import hashlib
import math
import re
from datetime import datetime
from typing import Any, Dict, List, NamedTuple, Optional

SCHEMA_VERSION = 1
MAX_PENDING_EVENTS = 2048
MAX_REQUEST_SECONDS = 31 * 86400
MAX_EVENT_AGE_SECONDS = 24 * 3600
MAX_SAMPLE_GAP_SECONDS = 2.5
MAX_SAMPLE_PERIOD = 60.0
SAMPLE_BRACKET_SECONDS = MAX_SAMPLE_GAP_SECONDS * MAX_SAMPLE_PERIOD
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
    r"fetched=([\d.]+)\s+MB\s+prompt=(\d+)\s+output=(\d+)(?=$|\s|,(?=\s|$))"
)
REQ_DONE_RE = re.compile(
    r"(Anthropic message|Chat completion):\s+model=([^,]+),\s+(\d+)\s+tokens\s+in\s+([\d.]+)s\s+\(([\d.]+)\s+tok/s\)"
    r"(?:,\s+prompt:\s+(\d+)(?=$|\s|,(?=\s|$)))?"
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


def token_count(value):
    """JSON counters share the native log range; reject booleans and fractions."""
    result = number(value, True)
    if result is None or not result.is_integer() or result > 10**12:
        return None
    return int(result)


def count(token):
    value = token_count(int(token))
    if value is None:
        raise ValueError("invalid log count")
    return value


def identity_text(value, limit=512):
    if not isinstance(value, str) or not value or len(value) > limit or any(ord(c) < 32 for c in value):
        raise ValueError("invalid log identity")
    return value


SENSORS = {
    "system_watts", "gpu_watts", "mem_vr_watts", "cpu_rail_watts", "gpu_active_pct",
    "cpu_temp_c", "gpu_temp_c", "model_memory_gb", "swap_used_mb", "sample_interval_s",
}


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
            if key == "ts" or key in rejected:
                continue
            if key in SENSORS:
                # Normalize before comparing: True and 1 compare equal in Python.
                value = number(value, not key.endswith("_temp_c"))
                if key == "gpu_active_pct" and value is not None and value > 100:
                    continue
            if value is None:
                continue
            if key in row and row[key] != value:
                row.pop(key)
                rejected.add(key)
            else:
                row[key] = value
    return [rows[ts] for ts in sorted(rows)]


def _spans(rows, start, end):
    """Clip admissible intervals once, independent of individual sensor gaps."""
    for left, right in zip(rows, rows[1:]):
        lo, hi = left["ts"], right["ts"]
        if lo >= end:
            break
        if hi <= start:
            continue
        # Only legacy points lack a sampling period. A 250 ms recorder must
        # not interpolate across the same gaps as a one-second recorder.
        periods = [r.get("sample_interval_s") for r in (left, right)]
        period = min(MAX_SAMPLE_PERIOD, max((p for p in periods if p), default=1.0))
        gap = hi - lo
        if not 0 < gap <= MAX_SAMPLE_GAP_SECONDS * period:
            continue
        a, b = max(start, lo), min(end, hi)
        yield left, right, a, b, (a - lo) / gap, (b - lo) / gap


def samples_cover(rows, start, end):
    """Do the in-memory timestamps bracket the request without a sampling gap?"""
    cursor = start
    for _, _, a, b, _, _ in _spans(rows, start, end):
        if a != cursor:
            return False
        cursor = b
    return cursor == end


class Reading(NamedTuple):
    average: Optional[float] = None
    peak: Optional[float] = None
    seconds: float = 0.0
    integral: Optional[float] = None


class SampleWindow:
    """Time-weighted sensor readings on one known phase, without extrapolation."""

    def __init__(self, rows, start, end):
        self.start, self.end = start, end
        if start is None or end is None or end <= start:
            self.points = self.spans = []
        else:
            self.points = [p for p in rows if start <= p["ts"] <= end]
            self.spans = list(_spans(rows, start, end))

    def read(self, key):
        peak = max((p[key] for p in self.points if key in p), default=None)
        covered = integral = 0.0
        cursor = self.start
        contiguous = True
        for left, right, a, b, fa, fb in self.spans:
            if key not in left or key not in right:
                continue
            v0, v1 = left[key], right[key]
            va = v0 * (1 - fa) + v1 * fa
            vb = v0 * (1 - fb) + v1 * fb
            integral += (va / 2 + vb / 2) * (b - a)
            covered += b - a
            peak = max(va, vb, peak if peak is not None else va)
            # Edges are clipped from the same ordered timestamps. A duration
            # tolerance would convert real (even millisecond) holes into energy.
            contiguous = contiguous and cursor == a
            cursor = b
        average = number(integral / covered) if covered else None
        total = number(integral) if covered and contiguous and cursor == self.end else None
        return Reading(round(average, 2) if average is not None else None,
                       round(peak, 2) if number(peak) is not None else None,
                       round(covered, 3), total)


def _ratio(numerator, denominator, digits):
    if numerator is None or not denominator:
        return None
    value = number(numerator / denominator, True)
    return round(value, digits) if value is not None else None


def request_energy_metrics(joules, tokens):
    """Derive energy columns from the same fully observed system window."""
    return {
        "request_energy_joules": round(joules, 4) if joules is not None else None,
        "request_energy_wh": _ratio(joules, 3600, 5),
        "joules_per_output_token": _ratio(joules, tokens, 3),
    }


def align_power(samples: List[Dict[str, Any]], start_ts: float, decode_ts: Optional[float], end_ts: float,
                request_seconds: float, decode_seconds: Optional[float], output_tokens: int) -> Dict[str, Any]:
    if number(start_ts) is None or number(end_ts) is None or end_ts <= start_ts:
        return {"power_samples": 0, "power_scope": "system_window",
                "decode_tok_per_system_watt": None, "decode_tok_per_gpu_watt": None}
    rows = [r for r in merge_samples(samples)
            if start_ts - SAMPLE_BRACKET_SECONDS <= r["ts"] <= end_ts + SAMPLE_BRACKET_SECONDS]
    decode_end = None
    if number(decode_ts) is None or not start_ts <= decode_ts <= end_ts:
        decode_ts = None
    elif number(decode_seconds, True):
        stop = decode_ts + decode_seconds
        # Reconstruct the logged millisecond endpoint before comparing it to
        # the last sample. Binary epoch addition can otherwise move it one ULP.
        if round(decode_ts, 3) == decode_ts and round(decode_seconds, 3) == decode_seconds:
            stop = round(stop, 3)
        if stop <= end_ts + 1e-6:
            decode_end = min(stop, end_ts)

    whole = SampleWindow(rows, start_ts, end_ts)
    prefill = SampleWindow(rows, start_ts, decode_ts)
    decode = SampleWindow(rows, decode_ts, decode_end)
    system, gpu = whole.read("system_watts"), whole.read("gpu_watts")
    pre_sys = prefill.read("system_watts")
    dec_sys, dec_gpu = decode.read("system_watts"), decode.read("gpu_watts")
    duration = number(request_seconds, True)
    req_j = system.integral if duration and abs(end_ts - start_ts - duration) <= 1e-6 else None
    dec_j = dec_sys.integral
    tokens = token_count(output_tokens) or None
    return {
        "power_samples": sum("system_watts" in p or "gpu_watts" in p for p in whole.points),
        "power_scope": "system_window",
        "system_power_coverage_seconds": system.seconds,
        "gpu_power_coverage_seconds": gpu.seconds,
        "prefill_power_coverage_seconds": pre_sys.seconds,
        "decode_power_coverage_seconds": dec_sys.seconds,
        "decode_gpu_coverage_seconds": dec_gpu.seconds,
        "avg_system_watts": system.average, "max_system_watts": system.peak,
        "prefill_avg_system_watts": pre_sys.average, "decode_avg_system_watts": dec_sys.average,
        "avg_gpu_watts": gpu.average, "max_gpu_watts": gpu.peak,
        "prefill_avg_gpu_watts": prefill.read("gpu_watts").average, "decode_avg_gpu_watts": dec_gpu.average,
        "avg_mem_vr_watts": whole.read("mem_vr_watts").average,
        "avg_cpu_rail_watts": whole.read("cpu_rail_watts").average,
        "avg_gpu_active_pct": whole.read("gpu_active_pct").average,
        "max_cpu_temp_c": whole.read("cpu_temp_c").peak,
        "max_gpu_temp_c": whole.read("gpu_temp_c").peak,
        "max_model_memory_gb": whole.read("model_memory_gb").peak,
        "max_swap_used_mb": whole.read("swap_used_mb").peak,
        # Derive each ratio independently from the unrounded, complete integral.
        **request_energy_metrics(req_j, tokens),
        "decode_energy_joules": round(dec_j, 4) if dec_j is not None else None,
        "decode_joules_per_token": _ratio(dec_j, tokens, 3),
        "decode_tok_per_system_watt": _ratio(tokens, dec_j, 4),
        "decode_tok_per_gpu_watt": _ratio(tokens, dec_gpu.integral, 4),
    }


def phase_metrics(start, end, output, reported, measured_start, measured_end):
    """An MTP end may precede the request footer. That tail isn't prefill."""
    decode_start = seconds = source = rate = None
    if (measured_start is not None and measured_end is not None
            and start <= measured_start < measured_end <= end):
        decode_start = measured_start
        seconds = round(measured_end - measured_start, 3)
        source = "matched_mtp"
        rate = _ratio(output, seconds, 2) if output else None
    elif output and reported:
        estimate = round(output / reported, 3)
        if 0 < estimate <= round(end - start, 3):
            decode_start = round(end - estimate, 3)
            seconds = estimate
            source = "reported_rate_estimate"
            # The rounded estimate is for phase alignment, not a new speed measurement.
            rate = reported
    return decode_start, seconds, source, rate


def prefill_metrics(start, decode_start, prompt, uncached):
    seconds = round(decode_start - start, 3) if decode_start is not None else None
    divisor = seconds if seconds and seconds > 0.01 else None
    return {
        "prefill_seconds": seconds,
        "effective_prefill_tok_s": _ratio(prompt or None, divisor, 1),
        "uncached_prefill_tok_s": _ratio(uncached or None, divisor, 1),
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
            cycles = count(m[4])
            self._remember(self._mtp_end, uid, {
                "ts": ts, "uid": uid, "finish_reason": identity_text(m[2], 128), "mtp_tokens": count(m[3]),
                "mtp_cycles": cycles, "tok_per_cycle": metric(m[5]) if cycles else None,
                "mtp_accepted": accepted, "mtp_drafted": drafted, "mtp_accept_pct": pct if drafted else None,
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
            hits, misses = count(m[3]), count(m[4])
            self._remember(self._moe, request_id, {
                "ts": ts, "request_id": request_id, "moe_hit_rate_pct": rate if hits + misses else None,
                "moe_hits": hits, "moe_misses": misses,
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
        if not model or duration > MAX_REQUEST_SECONDS:
            return None
        # Sensor points and log timestamps use millisecond precision. Align all
        # phase edges to that same clock, including fractional request lengths.
        start = round(ts - round(duration, 3), 3)
        try:
            prompt = count(m[6]) if m[6] else None
        except ValueError:
            # A bad optional counter cannot erase valid output usage.
            prompt = None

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
        if (mtp_start and (mtp_start.get("ambiguous") or not start <= mtp_start["ts"] < mtp["ts"] <= ts)):
            mtp_start = None
        if prompt is None and mtp_start:
            prompt = token_count(mtp_start["primed_tokens"] + 1)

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
        decode_start, decode_seconds, timing_source, decode_rate = phase_metrics(
            start, ts, output, reported, mtp_start and mtp_start["ts"], mtp and mtp["ts"])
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
            **prefill_metrics(start, decode_start, prompt, uncached), "decode_seconds": decode_seconds,
            "timing_source": timing_source, "reported_decode_tok_s": reported,
            "cache_attribution": ("request_id" if moe else "unique_prompt_window") if cache else None,
            "mtp_attribution": "unique_output_window" if mtp else None,
            "moe_attribution": "unique_output_window" if moe else None,
            "decode_tok_s": decode_rate,
            "end_to_end_tok_s": _ratio(output, duration, 2),
            **{k: mtp.get(k) if mtp else None for k in (
                "finish_reason", "mtp_cycles", "tok_per_cycle", "mtp_accept_pct", "mtp_accepted",
                "mtp_drafted", "backbone_ms", "mtp_ms")},
            **{k: moe.get(k) if moe else None for k in (
                "moe_hit_rate_pct", "moe_hits", "moe_misses", "moe_fetched_mb")},
        }
