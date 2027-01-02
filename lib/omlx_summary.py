"""Read-only oMLX report: normalize once for the terminal, buckets and CSV."""
from __future__ import annotations

import math
import statistics
from bisect import bisect_right
from datetime import datetime

from omlx_metrics import MAX_REQUEST_SECONDS, number, prefill_metrics, request_energy_metrics, token_count


COUNTS = {
    "prompt_tokens", "cached_tokens", "uncached_prompt_tokens", "output_tokens",
    "mtp_cycles", "mtp_accepted", "mtp_drafted", "moe_hits", "moe_misses", "power_samples",
}
SIGNED = {"started_ts", "ended_ts", "decode_started_ts", "max_cpu_temp_c", "max_gpu_temp_c"}
RATIOS = {"cache_hit_pct", "mtp_accept_pct", "moe_hit_rate_pct", "avg_gpu_active_pct"}
DURATIONS = {
    "request_seconds", "decode_seconds", "prefill_seconds",
    "system_power_coverage_seconds", "gpu_power_coverage_seconds",
    "prefill_power_coverage_seconds", "decode_power_coverage_seconds", "decode_gpu_coverage_seconds",
}
MEASUREMENTS = {
    "cache_lookup_ms", "cache_reconstruct_ms", "reported_decode_tok_s", "decode_tok_s",
    "end_to_end_tok_s", "effective_prefill_tok_s", "uncached_prefill_tok_s", "backbone_ms",
    "mtp_ms", "tok_per_cycle", "moe_fetched_mb", "avg_system_watts", "max_system_watts",
    "avg_gpu_watts", "max_gpu_watts", "prefill_avg_system_watts", "decode_avg_system_watts",
    "prefill_avg_gpu_watts", "decode_avg_gpu_watts", "avg_mem_vr_watts", "avg_cpu_rail_watts",
    "max_model_memory_gb", "max_swap_used_mb", "request_energy_joules", "request_energy_wh",
    "decode_energy_joules", "joules_per_output_token", "decode_joules_per_token",
    "decode_tok_per_system_watt", "decode_tok_per_gpu_watt",
} | SIGNED | RATIOS | DURATIONS


def _normalize_counts(row):
    for key in COUNTS.intersection(row):
        row[key] = token_count(row[key])
    prompt = row.setdefault("prompt_tokens", None)
    cached = row.setdefault("cached_tokens", None)
    if prompt is not None and cached is not None and cached > prompt:
        cached = row["cached_tokens"] = None
    # A rounded or stale per-row percentage is not evidence for missing counters.
    paired = prompt is not None and cached is not None
    row["uncached_prompt_tokens"] = prompt - cached if paired else None
    row["cache_hit_pct"] = round(100 * cached / prompt, 1) if paired and prompt else None
    if not paired and "uncached_prefill_tok_s" in row:
        row["uncached_prefill_tok_s"] = None
    accepted, drafted = row.get("mtp_accepted"), row.get("mtp_drafted")
    if drafted == 0 or (accepted is not None and drafted is not None and accepted > drafted):
        row["mtp_accept_pct"] = None
    if row.get("mtp_cycles") == 0:
        row["tok_per_cycle"] = None
    if row.get("moe_hits") == row.get("moe_misses") == 0:
        row["moe_hit_rate_pct"] = None


def _normalize_phases(row):
    # Historical MTP rows charged time after the last decode to prefill; some
    # reported estimates also got rounded twice or placed outside the request.
    source = row.get("timing_source")
    start, decode = row.get("started_ts"), row.get("decode_started_ts")
    end, seconds = row.get("ended_ts"), row.get("decode_seconds")
    reported, duration = row.get("reported_decode_tok_s"), row.get("request_seconds")
    timed = source in ("matched_mtp", "reported_rate_estimate")
    invalid = timed and seconds is not None and (not seconds or (duration is not None and seconds > duration))
    if timed and None not in (start, decode, end, seconds):
        invalid |= not (start <= decode < end and decode + seconds <= end + 1e-6)
        if not invalid:
            row.update(prefill_metrics(start, decode, row["prompt_tokens"], row["uncached_prompt_tokens"]))
    if source == "reported_rate_estimate" and reported:
        if duration is not None and round(row["output_tokens"] / reported, 3) > duration:
            invalid = True
        row["decode_tok_s"] = reported
    if invalid:
        for field in ("decode_seconds", "prefill_seconds", "decode_tok_s", "decode_started_ts",
                      "decode_started_at", "effective_prefill_tok_s", "uncached_prefill_tok_s",
                      "prefill_avg_system_watts", "prefill_avg_gpu_watts", "decode_avg_system_watts",
                      "decode_avg_gpu_watts"):
            if field in row:
                row[field] = None
        row["timing_source"] = None
    if (not row["output_tokens"] or row.get("decode_tok_s") == 0
            or (source is None and reported is not None and seconds is None)):
        row["decode_tok_s"] = None


def _complete(row, coverage, phase):
    return bool(row.get(phase) and row.get(coverage) == row[phase])


def _normalize_energy(row):
    # A partial average remains useful. A partial total or efficiency does not.
    for watts, coverage, phase in (
        ("avg_system_watts", "system_power_coverage_seconds", "request_seconds"),
        ("avg_gpu_watts", "gpu_power_coverage_seconds", "request_seconds"),
        ("decode_avg_system_watts", "decode_power_coverage_seconds", "decode_seconds"),
        ("decode_avg_gpu_watts", "decode_gpu_coverage_seconds", "decode_seconds"),
        ("prefill_avg_system_watts", "prefill_power_coverage_seconds", "prefill_seconds"),
    ):
        if coverage not in row:  # Legacy measurements with no sampling metadata.
            continue
        seconds = row[coverage]
        if not seconds or (row.get(phase) is not None and seconds > row[phase]):
            row[watts] = None
    for coverage, phase, fields in (
        ("system_power_coverage_seconds", "request_seconds",
         ("request_energy_joules", "request_energy_wh", "joules_per_output_token")),
        ("decode_power_coverage_seconds", "decode_seconds",
         ("decode_energy_joules", "decode_joules_per_token", "decode_tok_per_system_watt")),
        ("decode_gpu_coverage_seconds", "decode_seconds", ("decode_tok_per_gpu_watt",)),
    ):
        if coverage in row and not _complete(row, coverage, phase):
            for key in fields:
                if key in row:
                    row[key] = None
    if (_complete(row, "system_power_coverage_seconds", "request_seconds")
            and row.get("power_scope") == "system_window"):
        row.update(request_energy_metrics(row.get("request_energy_joules"), row["output_tokens"]))
    if not row["output_tokens"]:
        for key in ("joules_per_output_token", "decode_joules_per_token",
                    "decode_tok_per_system_watt", "decode_tok_per_gpu_watt"):
            if key in row:
                row[key] = None


def _ended(row):
    if row.get("ended_ts") is not None:
        return row["ended_ts"]
    try:
        stamp = row["ended_at"]
        if stamp.endswith("Z"):
            stamp = stamp[:-1] + "+00:00"
        return datetime.fromisoformat(stamp).timestamp()
    except (ValueError, OverflowError, OSError):
        return -math.inf


def summary_rows(records, model=""):
    """Keep valid requests and extra CSV columns; never mutate the ledger."""
    result = []
    for item in records:
        if not isinstance(item, dict) or not isinstance(item.get("model"), str) or not item["model"]:
            continue
        if not isinstance(item.get("ended_at"), str) or (model and model != item["model"]):
            continue
        if token_count(item.get("output_tokens")) is None:
            continue
        row = dict(item)
        for key in MEASUREMENTS.intersection(row):
            value = number(row[key], key not in SIGNED)
            if value is not None and ((key in RATIOS and value > 100)
                                      or (key in DURATIONS and value > MAX_REQUEST_SECONDS)):
                value = None
            row[key] = value
        _normalize_counts(row)
        _normalize_phases(row)
        _normalize_energy(row)
        result.append(row)
    # Python's stable sort keeps ledger order for simultaneous completions.
    return sorted(result, key=_ended)


def _values(rows, key):
    return [r[key] for r in rows if r.get(key) is not None]


def _mean(rows, key):
    values = _values(rows, key)
    return statistics.mean(values) if values else None


def _pct(values, fraction):
    """Inclusive linear interpolation: p50 equals the median even for two rows."""
    if not values:
        return None
    ordered = sorted(values)
    index = (len(ordered) - 1) * max(0, min(1, fraction))
    lo, hi = math.floor(index), math.ceil(index)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (index - lo)


def _fmt(value, suffix=""):
    if value is None:
        return "-"
    if 0 < abs(value) < .005:
        return f"{value:.3g}{suffix}"
    return f"{value:.2f}{suffix}"


def _cache(rows):
    comparable = [r for r in rows if r["prompt_tokens"] and r["cached_tokens"] is not None]
    total = sum(r["prompt_tokens"] for r in comparable)
    cached = sum(r["cached_tokens"] for r in comparable)
    return len(comparable), cached, total, 100 * cached / total if total else None


def _system_windows(rows):
    return [r for r in rows if r.get("power_scope") in (None, "system_window")]


def _power(rows, metric):
    """Mean over observed request-seconds, not a mean of different-length means."""
    watts, coverage = f"avg_{metric}_watts", f"{metric}_power_coverage_seconds"
    pairs = [(r[watts], r[coverage]) for r in rows if r.get(watts) is not None and r.get(coverage)]
    if not pairs:
        # Never silently give a legacy row a made-up one-second weight.
        return _mean([r for r in rows if coverage not in r], watts), None
    duration = math.fsum(t for _, t in pairs)
    return sum(w * (t / duration) for w, t in pairs), duration


def _power_lines(rows):
    windows = _system_windows(rows)
    system, sys_seconds = _power(windows, "system")
    gpu, gpu_seconds = _power(windows, "gpu")
    peak = max(_values(windows, "max_system_watts"), default=None)
    complete = [r for r in rows if r.get("power_scope") == "system_window" and r["output_tokens"]
                and _complete(r, "system_power_coverage_seconds", "request_seconds")
                and r.get("request_energy_joules") is not None]
    if system is None and gpu is None and peak is None and not complete:
        return
    output = sum(r["output_tokens"] for r in complete)
    ratio = sum(r["request_energy_joules"] / output for r in complete) if output else None
    yield (f"  Power (W):     system avg={_fmt(system, 'W')} (max {_fmt(peak, 'W')})  "
           f"GPU avg={_fmt(gpu, 'W')}  system-window J/tok={_fmt(ratio)} "
           f"({len(complete)}/{len(rows)} complete with output; {output:,} tok)")

    def observed(value, seconds):
        if seconds is None and value is not None:
            return "legacy request mean"
        return _fmt(seconds, "s")

    yield (f"  Observed request windows: system {observed(system, sys_seconds)}, "
           f"GPU {observed(gpu, gpu_seconds)} (overlaps counted per request)")


BUCKETS = ("<2k", "2k-8k", "8k-32k", "32k-128k", "128k+", "unknown")


def _bucket_lines(rows):
    groups = {name: [] for name in BUCKETS}
    for row in rows:
        count = row["prompt_tokens"]
        label = "unknown" if count is None else BUCKETS[bisect_right((2048, 8192, 32768, 131072), count)]
        groups[label].append(row)
    yield "\n  Prompt Context Buckets:"
    yield (f"  {'Bucket':<10s} {'N':>4s} {'Cache%':>7s} {'Prefill(s)':>10s} {'Decode(t/s)':>11s} "
           f"{'MTP%':>6s} {'MoE%':>6s} {'SysW':>6s} {'GpuW':>6s}")
    for label, sub in groups.items():
        if sub:
            windows = _system_windows(sub)
            yield (f"  {label:<10s} {len(sub):4d} {_fmt(_cache(sub)[3]):>7s} "
                   f"{_fmt(_mean(sub, 'prefill_seconds')):>10s} {_fmt(_mean(sub, 'decode_tok_s')):>11s} "
                   f"{_fmt(_mean(sub, 'mtp_accept_pct')):>6s} {_fmt(_mean(sub, 'moe_hit_rate_pct')):>6s} "
                   f"{_fmt(_power(windows, 'system')[0]):>6s} {_fmt(_power(windows, 'gpu')[0]):>6s}")


def _recent(row):
    prompt, cached = row["prompt_tokens"], row["cached_tokens"]
    pace = _fmt(row.get("decode_tok_s"), " t/s")
    if row.get("timing_source") == "reported_rate_estimate" and row.get("decode_tok_s") is not None:
        pace = "~" + pace
    return (f"  {row['ended_at']} model={row['model']} prompt={prompt if prompt is not None else '-':>6} "
            f"(cache={cached if cached is not None else '-':>6}) out={row['output_tokens']:>4d} "
            f"prefill={_fmt(row.get('prefill_seconds'), 's'):>7s} decode={pace:>10s} "
            f"moe={_fmt(row.get('moe_hit_rate_pct'), '%'):>6s} sys={_fmt(row.get('avg_system_watts'), 'W'):>7s} "
            f"gpu={_fmt(row.get('avg_gpu_watts'), 'W'):>7s}")


def summary_lines(rows, source, recent=8):
    n = len(rows)
    prompts = _values(rows, "prompt_tokens")
    prompt = f"{sum(prompts):,} tok" if prompts else "unknown"
    output = sum(r["output_tokens"] for r in rows)
    yield f"oMLX Real-World Metrics ({source})"
    yield f"  Requests: {n} | Prompt: {prompt} ({len(prompts)}/{n} known) | Output: {output:,} tok"
    paired, cached, total, rate = _cache(rows)
    if paired:
        yield f"  Cache: {cached:,} / {total:,} prompt tok ({rate:.1f}%; {paired}/{n} comparable)"
    else:
        yield f"  Cache: unknown (0/{n} comparable)"
    decode = _values(rows, "decode_tok_s")
    if decode:
        estimates = sum(r.get("timing_source") == "reported_rate_estimate" and r.get("decode_tok_s") is not None
                        for r in rows)
        yield (f"  Decode tok/s:  mean={statistics.mean(decode):.2f}  p50={_pct(decode, .5):.2f}  "
               f"p90={_pct(decode, .9):.2f}  max={max(decode):.2f}  (n={len(decode)}, {estimates} estimated)")
    e2e = _values(rows, "end_to_end_tok_s")
    if e2e:
        yield (f"  End2End tok/s: mean={statistics.mean(e2e):.2f}  p50={_pct(e2e, .5):.2f}  "
               f"max={max(e2e):.2f}  (n={len(e2e)})")
    accept, cycles, hit = (_mean(rows, key) for key in ("mtp_accept_pct", "tok_per_cycle", "moe_hit_rate_pct"))
    if (accept, cycles, hit) != (None, None, None):
        yield (f"  MTP & MoE:     accept={_fmt(accept, '%')}  tok/cycle={_fmt(cycles)}  "
               f"MoE hit={_fmt(hit, '%')}  (request means)")
    yield from _power_lines(rows)
    yield from _bucket_lines(rows)
    if recent > 0:
        yield f"\n  Last {min(recent, n)} Requests:"
        for row in rows[-recent:]:
            yield _recent(row)
