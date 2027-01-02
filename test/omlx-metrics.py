"""Offline numerical contracts for oMLX log -> window -> summary/CSV."""
import csv
import importlib.util
import io
import json
import math
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

LIB = Path(__file__).resolve().parents[1] / "lib"
sys.path.insert(0, str(LIB))
spec = importlib.util.spec_from_file_location("omlx_fixture", LIB / "omlx-telemetry.py")
tel = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tel)


def main(*argv):
    buf = io.StringIO()
    with redirect_stdout(buf), patch.object(sys, "argv", ["omlx-telemetry.py", *map(str, argv)]):
        status = tel.main()
    if status != 0:
        raise AssertionError((status, buf.getvalue()))
    return buf.getvalue()


def log(t, message):
    return f"2026-12-20 12:00:{t:06.3f} - fixture - {message}\n".replace(".", ",", 1)


def done(t=10, n=10, seconds=10, rate=2):
    return log(t, f"Anthropic message: model=alpha, {n} tokens in {seconds}s ({rate} tok/s), prompt: 100")


def mtp(start, end):
    return [
        log(start, "MTP path activated for uid=7 (batch=1, primed=99)"),
        log(end, "MTP[7] finish=stop tokens=10 cycles=5 tok/cycle=2.0 accept=8/10 (80%) "
                 "timing[backbone=1ms mtp=2ms sample=1ms cache=2ms]"),
    ]


def parse(lines):
    parser = tel.OmlxLogParser()
    return next(row for row in map(parser.feed_line, lines) if row)


def point(t, w=100, **extras):
    return {"ts": t, "system_watts": w, **extras}


def row(**extras):
    return {"model": "alpha", "ended_at": "2026-12-20T12:00:10+00:00", "output_tokens": 10, **extras}


class Timing(unittest.TestCase):
    def test_optional_prompt_requires_a_whole_counter_not_a_numeric_prefix(self):
        for suffix in ("12.5", "12,345", "12k", "1000000000001"):
            result = tel.OmlxLogParser().feed_line(done().replace("prompt: 100", "prompt: " + suffix))
            self.assertIsNotNone(result, suffix)
            self.assertEqual(result["output_tokens"], 10, suffix)
            self.assertIsNone(result["prompt_tokens"], suffix)
        valid = parse([done().strip() + ", next: yes\n"])
        self.assertEqual(valid["prompt_tokens"], 100)

    def test_moe_partial_output_counter_cannot_attach_to_the_wrong_request(self):
        msg = "MoE offload: request=foo hit_rate=90% hits=9 misses=1 fetched=0 MB prompt=100 output=10.5"
        data = parse([log(9, msg), done()])
        self.assertIsNone(data["moe_hit_rate_pct"])

    def test_mtp_drain_time_is_not_prefill(self):
        data = parse([*mtp(2, 8), done()])
        self.assertEqual(data["decode_seconds"], 6)
        self.assertEqual(data["prefill_seconds"], 2)
        self.assertEqual(data["effective_prefill_tok_s"], 50)

    def test_earlier_start_cannot_authorize_phase_outside_request(self):
        data = parse([*mtp(1, 7), done(seconds=8)])
        self.assertNotEqual(data["timing_source"], "matched_mtp")
        self.assertGreaterEqual(data["decode_started_ts"], data["started_ts"])

    def test_rate_estimate_does_not_round_trip_through_milliseconds(self):
        data = parse([done(n=1, seconds=1, rate=30)])
        self.assertEqual(data["timing_source"], "reported_rate_estimate")
        self.assertEqual(data["decode_tok_s"], 30)

    def test_too_slow_report_is_preserved_but_not_measured_decode(self):
        data = parse([done(n=10, seconds=2, rate=1)])
        self.assertEqual(data["reported_decode_tok_s"], 1)
        self.assertIsNone(data["decode_tok_s"])
        self.assertIsNone(data["decode_seconds"])

    def test_no_output_cannot_have_a_positive_decode_rate(self):
        data = parse([done(n=0, rate=40)])
        self.assertIsNone(data["decode_tok_s"])
        self.assertIsNone(data["decode_seconds"])

    def test_no_trials_has_no_acceptance_percentage(self):
        first, last = mtp(2, 8)
        data = parse([first, last.replace("8/10 (80%)", "0/0 (0%)"), done()])
        self.assertIsNone(data["mtp_accept_pct"])

    def test_no_hits_or_misses_has_no_hit_percentage(self):
        msg = "MoE offload: request=foo hit_rate=0% hits=0 misses=0 fetched=0 MB prompt=100 output=10"
        data = parse([log(9, msg), done()])
        self.assertIsNone(data["moe_hit_rate_pct"])

    def test_submillisecond_duration_and_tiny_rate_cannot_produce_nonfinite_ledger_cells(self):
        data = parse([done(n=1, seconds="0." + "0" * 319 + "1", rate=0)])
        self.assertIsNone(data["end_to_end_tok_s"])
        json.dumps(data, allow_nan=False)

    def test_mtp_priming_plus_one_respects_count_limit(self):
        first, last = mtp(2, 8)
        data = parse([first.replace("primed=99", "primed=1000000000000"), last,
                      done().replace(", prompt: 100", "")])
        self.assertIsNone(data["prompt_tokens"])


class Windows(unittest.TestCase):
    def test_subsecond_sampling_does_not_hide_missing_points(self):
        points = [point(t, sample_interval_s=0.25) for t in (0, 0.25, 1, 1.25)]
        data = tel.align_power(points, 0, 0, 1.25, 1.25, 1.25, 5)
        self.assertEqual(data["system_power_coverage_seconds"], 0.5)
        self.assertIsNone(data["request_energy_joules"])

    def test_millisecond_gap_does_not_make_half_observed_window_whole(self):
        data = tel.align_power([point(0), point(0.001)], 0, 0, 0.002, 0.002, 0.002, 1)
        self.assertIsNone(data["request_energy_joules"])
        self.assertIsNone(data["decode_energy_joules"])
        self.assertIsNone(data.get("decode_tok_per_system_watt"))

    def test_missing_interior_readout_is_not_a_rounding_error(self):
        points = [point(t, 100 if t != 1 else None) for t in (0, 0.999, 1, 1.001, 2)]
        data = tel.align_power(points, 0, 0, 2, 2, 2, 5)
        self.assertAlmostEqual(data["avg_system_watts"], 100)
        self.assertIsNone(data["request_energy_joules"])

    def test_decode_after_request_end_is_not_a_complete_phase(self):
        data = tel.align_power([point(0), point(1), point(2)], 0, 1, 2, 2, 2, 10)
        self.assertEqual(data["request_energy_joules"], 200)
        self.assertIsNone(data["decode_energy_joules"])

    def test_integral_rounding_is_last_not_first(self):
        data = tel.align_power([point(0, 1.34), point(0.003, 1.34)], 0, 0, 0.003, 0.003, 0.003, 1)
        self.assertEqual(data["joules_per_output_token"], 0.004)
        self.assertEqual(data["decode_joules_per_token"], 0.004)

    def test_gpu_activity_is_a_percentage(self):
        data = tel.align_power([point(0, gpu_active_pct=101), point(1, gpu_active_pct=101)], 0, 0, 1, 1, 1, 1)
        self.assertIsNone(data["avg_gpu_active_pct"])

    def test_nonfinite_integral_does_not_break_json(self):
        data = tel.align_power([point(0, 1e308), point(2, 1e308)], 0, 0, 2, 2, 2, 1)
        self.assertIsNone(data["request_energy_joules"])
        json.dumps(data, allow_nan=False)

    def test_equal_bool_and_numeric_duplicates_are_order_independent(self):
        samples = [point(0, True), point(0, 1), point(1, 1)]
        a = tel.align_power(samples, 0, 0, 1, 1, 1, 1)
        b = tel.align_power(samples[::-1], 0, 0, 1, 1, 1, 1)
        self.assertEqual(a, b)
        self.assertEqual(a["request_energy_joules"], 1)

    def test_independent_sensor_gaps(self):
        points = [point(0, gpu_watts=40), point(1), point(2, gpu_watts=40)]
        data = tel.align_power(points, 0, 0, 2, 2, 2, 10)
        self.assertEqual(data["request_energy_joules"], 200)
        self.assertIsNone(data["avg_gpu_watts"])
        self.assertEqual(data["gpu_power_coverage_seconds"], 0)

    def test_timestamps_at_epoch_boundaries_are_not_false_gaps(self):
        start = 1797768010.1
        points = [point(start - 0.1), point(start + 0.4)]
        data = tel.align_power(points, start, start + 0.1, start + 0.3, 0.3, 0.2, 1)
        self.assertEqual(data["request_energy_joules"], 30)
        self.assertEqual(data["decode_energy_joules"], 20)

    def test_exact_millisecond_decode_boundary_before_late_footer(self):
        # In binary64, (epoch + .002) + .002 can be greater than epoch + .004.
        base = 1797768000
        points = [point(base + .002), point(base + .004)]
        data = tel.align_power(points, base, base + .002, base + 1, 1, .002, 1)
        self.assertIsNone(data["request_energy_joules"])
        self.assertEqual(data["decode_energy_joules"], .2)

    def test_disk_recovers_missing_quarter_second_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            request = parse([done(t=1, n=2, seconds=1, rate=2)])
            sequence = [point(request["started_ts"] + i / 4, 200 if i == 2 else 100, sample_interval_s=.25)
                        for i in range(5)]
            (base / "samples-2026-12-20.jsonl").write_text("".join(json.dumps(p) + "\n" for p in sequence))
            self.assertTrue(tel.commit_request(base, request, [sequence[0], sequence[-1]]))
            stored = json.loads((base / "requests.jsonl").read_text())
            self.assertEqual(stored["request_energy_joules"], 125)
            self.assertEqual(stored["decode_tok_per_system_watt"], 0.016)

    def test_no_disconnected_window_can_publish_efficiency(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            request = parse([done(t=1, n=1, seconds=.002, rate=500)])
            start = request["started_ts"]
            recent = [point(start, gpu_watts=5), point(start + .001, gpu_watts=5)]
            self.assertTrue(tel.commit_request(base, request, recent))
            stored = json.loads((base / "requests.jsonl").read_text())
            self.assertIsNone(stored["decode_tok_per_system_watt"])
            self.assertIsNone(stored["decode_tok_per_gpu_watt"])

    def test_clipped_ramp_interpolates_both_edges_of_each_phase(self):
        points = [point(0, 0), point(2, 100)]
        data = tel.align_power(points, .5, 1, 1.5, 1, .5, 10)
        self.assertEqual(data["avg_system_watts"], 50)
        self.assertEqual(data["max_system_watts"], 75)
        self.assertEqual(data["prefill_avg_system_watts"], 37.5)
        self.assertEqual(data["decode_avg_system_watts"], 62.5)
        self.assertEqual(data["request_energy_joules"], 50)
        self.assertEqual(data["decode_energy_joules"], 31.25)

    def test_conflicting_recent_duplicates_remain_unknown_after_disk_supplement(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            request = parse([done(t=1, n=2, seconds=1, rate=2)])
            start = request["started_ts"]
            stored = [point(start), point(start + .5), point(start + 1)]
            (base / "samples-2026-12-20.jsonl").write_text("".join(json.dumps(p) + "\n" for p in stored))
            self.assertTrue(tel.commit_request(base, request, [point(start, 100), point(start, 20)]))
            record = json.loads((base / "requests.jsonl").read_text())
            self.assertEqual(record["system_power_coverage_seconds"], .5)
            self.assertIsNone(record["request_energy_joules"])


class Reports(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.base = Path(work.name)
        self.path = self.base / "requests.jsonl"
        self.export = self.base / "summary.csv"

    def summary(self, entries, *args):
        data = "".join(json.dumps(item) + "\n" for item in entries)
        self.path.write_text(data, encoding="utf-8")
        text = main("summary", "--out-dir", self.base, "--csv", self.export, *args)
        self.assertEqual(self.path.read_text(encoding="utf-8"), data)
        with self.export.open(encoding="utf-8-sig", newline="") as fh:
            self.csv = list(csv.DictReader(fh))
        return text

    def test_unknown_is_not_zero_or_a_small_context(self):
        text = self.summary([row()])
        self.assertIn("Prompt: unknown", text)
        self.assertRegex(text, r"(?m)^  unknown\s+1\s+-")
        self.assertNotIn("<2k", text)

    def test_measured_zero_is_not_unknown(self):
        text = self.summary([row(prompt_tokens=0, cached_tokens=0, output_tokens=0)])
        self.assertIn("Prompt: 0 tok", text)
        self.assertIn("Output: 0 tok", text)
        self.assertEqual(self.csv[0]["cache_hit_pct"], "")

    def test_one_denominator_for_headline_bucket_and_csv(self):
        text = self.summary([row(prompt_tokens=100, cached_tokens=100, cache_hit_pct=100),
                             row(prompt_tokens=900, cached_tokens=0, cache_hit_pct=0),
                             row(prompt_tokens=1000),
                             row(cached_tokens=300)])
        self.assertIn("Prompt: 2,000 tok (3/4 known)", text)
        self.assertIn("Cache: 100 / 1,000 prompt tok (10.0%; 2/4 comparable)", text)
        self.assertRegex(text, r"(?m)^  <2k\s+3\s+10\.00\s")
        self.assertNotIn("cached 400", text)

    def test_raw_counts_override_stale_per_request_derivatives(self):
        self.summary([row(prompt_tokens=500, cached_tokens=125, cache_hit_pct=66, uncached_prompt_tokens=99)])
        self.assertEqual(float(self.csv[0]["cache_hit_pct"]), 25)
        self.assertEqual(self.csv[0]["uncached_prompt_tokens"], "375")

    def test_cache_count_beyond_prompt_invalidates_all_derivatives(self):
        text = self.summary([row(prompt_tokens=20, cached_tokens=30, cache_hit_pct=150, uncached_prompt_tokens=1)])
        self.assertIn("Cache: unknown", text)
        for key in ("cached_tokens", "cache_hit_pct", "uncached_prompt_tokens"):
            self.assertEqual(self.csv[0][key], "")

    def test_percentages_only_when_possible(self):
        text = self.summary([row(mtp_accept_pct=105, moe_hit_rate_pct=110, cache_hit_pct=101)])
        self.assertNotIn("105.00%", text)
        self.assertNotIn("110.00%", text)
        for key in ("cache_hit_pct", "mtp_accept_pct", "moe_hit_rate_pct"):
            self.assertEqual(self.csv[0][key], "")

    def test_counts_match_recorder_limits_and_stay_exact(self):
        text = self.summary([row(output_tokens=10**12, prompt_tokens=10**12), row(output_tokens=10**12 + 1),
                             row(output_tokens=2**53 + 1), row(output_tokens=True), row(output_tokens=.5)])
        self.assertIn("Requests: 1 |", text)
        self.assertIn("Output: 1,000,000,000,000 tok", text)
        self.assertRegex(text, r"(?m)^  128k\+\s+1\s")

    def test_every_context_boundary_belongs_to_one_bucket(self):
        counts = [0, 2047, 2048, 8191, 8192, 32767, 32768, 131071, 131072, 10**9]
        text = self.summary([row(prompt_tokens=n) for n in counts])
        for label in ("<2k", "2k-8k", "8k-32k", "32k-128k", "128k+"):
            line = next(line for line in text.splitlines() if line.strip().startswith(label + " "))
            self.assertEqual(line.split()[1], "2")

    def test_linear_percentiles_include_even_sample_median(self):
        text = self.summary([row(decode_tok_s=10, end_to_end_tok_s=5),
                             row(decode_tok_s=30, end_to_end_tok_s=15)])
        self.assertIn("p50=20.00  p90=28.00", text)
        self.assertIn("p50=10.00", text)

    def test_timing_estimates_are_labeled(self):
        text = self.summary([row(decode_tok_s=5, timing_source="reported_rate_estimate")])
        self.assertIn("1 estimated", text)

    def test_tok_per_cycle_without_acceptance_is_still_reported(self):
        self.assertIn("tok/cycle=1.25", self.summary([row(tok_per_cycle=1.25)]))

    def test_system_power_weighted_by_observed_seconds_with_true_peak(self):
        text = self.summary([row(avg_system_watts=10, max_system_watts=25, system_power_coverage_seconds=1),
                             row(avg_system_watts=30, max_system_watts=50, system_power_coverage_seconds=3)])
        self.assertIn("system avg=25.00W (max 50.00W)", text)
        self.assertIn("system 4.00s", text)

    def test_zero_power_is_valid_and_unknown_peak_not_a_mean(self):
        text = self.summary([row(avg_system_watts=0, system_power_coverage_seconds=1)])
        self.assertIn("system avg=0.00W (max -)", text)

    def test_system_energy_ratio_is_token_weighted_only_on_complete_windows(self):
        def observed(seconds, energy, n, **overrides):
            attrs = dict(power_scope="system_window", output_tokens=n, request_seconds=seconds,
                         system_power_coverage_seconds=seconds, request_energy_joules=energy,
                         joules_per_output_token=energy / n if n else None, avg_system_watts=energy / seconds)
            return row(**{**attrs, **overrides})
        text = self.summary([observed(1, 100, 10), observed(2, 200, 90), observed(1, 500, 0),
                             observed(2, 500, 1, system_power_coverage_seconds=1),
                             observed(1, 800, 1, power_scope="other")])
        self.assertIn("system-window J/tok=3.00", text)
        self.assertIn("2/5 complete with output", text)
        self.assertEqual(self.csv[3]["joules_per_output_token"], "")

    def test_csv_preserves_extra_fields_but_not_nonfinite_measurements(self):
        self.summary([row(max_system_watts=math.inf, request_energy_joules=math.nan,
                          moe_fetched_mb=-1, request_seconds=False, future_note="fixture")])
        for key in ("max_system_watts", "request_energy_joules", "moe_fetched_mb", "request_seconds"):
            self.assertEqual(self.csv[0][key], "")
        self.assertEqual(self.csv[0]["future_note"], "fixture")

    def test_legacy_timestamp_respects_offset_and_backfill_order(self):
        text = self.summary([row(model="new", ended_at="2026-12-20T08:00:00-04:00"),
                             row(model="old", ended_at="2026-12-20T18:00:00+08:00")], "--recent", 1)
        self.assertEqual([r["model"] for r in self.csv], ["old", "new"])
        tail = text.split("Last 1 Requests:")[-1]
        self.assertIn("08:00:00", tail)
        self.assertIn("model=new", tail)

    def test_same_timestamp_preserves_ledger_order_not_id_order(self):
        text = self.summary([row(record_id="zz", model="first"), row(record_id="aa", model="second")],
                            "--recent", 1)
        self.assertEqual([r["record_id"] for r in self.csv], ["zz", "aa"])
        self.assertIn("model=second", text.split("Last 1 Requests:")[-1])

    def test_exact_model_filter_applies_to_summary_and_csv(self):
        text = self.summary([row(), row(model="alpha-2", output_tokens=111)], "--model", "alpha", "--recent", 0)
        self.assertEqual(len(self.csv), 1)
        self.assertIn("Requests: 1", text)
        self.assertIn("Output: 10 tok", text)
        self.assertNotIn("Last ", text)

    def test_original_in_process_ingest_to_summary_and_csv(self):
        path = self.base / "sample.log"
        path.write_text(log(0, "Prefix cache restore for run: source=paged cached=75 suffix=25 blocks=1")
                        + "".join(mtp(2, 8)) + done())
        self.assertIn("ingested 1 new", main("ingest", "--log", path, "--out-dir", self.base))
        text = main("summary", "--out-dir", self.base, "--csv", self.export)
        self.assertIn("Decode tok/s", text)
        self.assertIn("75.0%", text)
        with self.export.open(encoding="utf-8-sig", newline="") as fh:
            data = next(csv.DictReader(fh))
        self.assertEqual(float(data["prefill_seconds"]), 2)
        self.assertEqual(float(data["uncached_prefill_tok_s"]), 12.5)

    def test_historical_mtp_export_uses_real_phase_start(self):
        self.summary([row(started_ts=10, ended_ts=20, decode_started_ts=12, decode_seconds=6,
                          timing_source="matched_mtp", prefill_seconds=4, prompt_tokens=100, cached_tokens=90)])
        self.assertEqual(float(self.csv[0]["prefill_seconds"]), 2)
        self.assertEqual(float(self.csv[0]["uncached_prefill_tok_s"]), 5)

    def test_unusable_historical_rate_is_not_mixed_into_measured_speeds(self):
        text = self.summary([row(request_seconds=1, decode_seconds=None, timing_source=None,
                                 reported_decode_tok_s=2, decode_tok_s=2)])
        self.assertNotIn("Decode tok/s:", text)
        self.assertEqual(self.csv[0]["decode_tok_s"], "")
        self.assertEqual(float(self.csv[0]["reported_decode_tok_s"]), 2)

    def test_estimate_correction_does_not_charge_the_meter_for_invalid_timing(self):
        text = self.summary([row(request_seconds=1, started_ts=10, ended_ts=11, decode_started_ts=9,
                                 decode_seconds=2, prefill_seconds=0, timing_source="reported_rate_estimate",
                                 decode_tok_s=5, reported_decode_tok_s=5, decode_power_coverage_seconds=2,
                                 decode_energy_joules=50, decode_tok_per_system_watt=0.2)])
        self.assertNotIn("Decode tok/s:", text)
        for key in ("decode_seconds", "decode_tok_s", "decode_energy_joules", "decode_tok_per_system_watt"):
            self.assertEqual(self.csv[0][key], "")

    def test_complete_energy_is_source_for_csv_and_headline(self):
        text = self.summary([row(power_scope="system_window", request_seconds=1,
                                 system_power_coverage_seconds=1, request_energy_joules=100,
                                 joules_per_output_token=99, request_energy_wh=55)])
        self.assertIn("system-window J/tok=10.00", text)
        self.assertEqual(float(self.csv[0]["joules_per_output_token"]), 10)
        self.assertEqual(float(self.csv[0]["request_energy_wh"]), 0.02778)

    def test_partial_does_not_pollute_aggregate_or_export(self):
        text = self.summary([row(power_scope="system_window", request_seconds=1, system_power_coverage_seconds=.999,
                                 request_energy_joules=1, avg_system_watts=1, joules_per_output_token=.1)])
        self.assertIn("system-window J/tok=-", text)
        self.assertEqual(self.csv[0]["request_energy_joules"], "")
        self.assertEqual(float(self.csv[0]["avg_system_watts"]), 1)

    def test_report_does_not_mix_a_different_meter_scope(self):
        text = self.summary([row(power_scope="system_window", avg_system_watts=30, max_system_watts=35,
                                 system_power_coverage_seconds=1),
                             row(power_scope="other", avg_system_watts=300, max_system_watts=350,
                                 system_power_coverage_seconds=10)])
        self.assertIn("system avg=30.00W (max 35.00W)", text)

    def test_untimed_power_is_labeled_and_not_mixed_with_timed_windows(self):
        old = row(avg_system_watts=150)
        self.assertIn("legacy request mean", self.summary([old]))
        text = self.summary([old, row(avg_system_watts=10, system_power_coverage_seconds=.5)])
        self.assertIn("system avg=10.00W", text)

    def test_small_nonzero_metrics_do_not_render_as_zero(self):
        text = self.summary([row(power_scope="system_window", request_seconds=1, system_power_coverage_seconds=1,
                                 request_energy_joules=.04, prefill_seconds=.003)])
        self.assertIn("system-window J/tok=0.004", text)
        self.assertIn("0.003s", text)

    def test_legacy_no_matching_and_empty_source(self):
        self.assertIn("No recorded requests yet", main("summary", "--out-dir", self.base))
        self.path.write_text(json.dumps(row()) + "\n")
        self.assertIn("No matching requests", main("summary", "--out-dir", self.base, "--model", "other"))

    def test_realistic_mixed_omlx_format_and_power_from_synthetic_samples(self):
        lines = [
            log(0, "Prefix cache restore for req-a: source=paged cached=26049 suffix=3739 blocks=4 "
                   "lookup=1.307ms reconstruct=15.059ms promote=True"),
            log(5, "MTP path activated for uid=1 (model has mtp_forward, batch=1, primed=29787)"),
            log(46, "MTP[1] finish=stop tokens=776 cycles=167 tok/cycle=4.65 accept=583/674 (86.5%) "
                    "depth[d1=143/160] copy=25/65 in 7 emits[init=1,draft=608,bonus=71,verify=96] "
                    "timing[backbone=39999.9ms mtp=864.2ms sample=6.7ms cache=37.2ms]"),
            log(46.005, "MoE offload: request=req-a hit_rate=84.4% hits=203625 misses=37779 "
                        "fetched=710269.4 MB prompt=29788 output=775"),
            log(46.010, "Anthropic message: model=alpha, 775 tokens in 46.01s (18.9 tok/s)"),
        ]
        base = tel.parse_log_ts("2026-12-20 12:00:00", "000")
        data = parse(lines)
        points = [point(base + t, 120 if t < 5 else 90) for t in range(-1, 50)]
        tel.commit_request(self.base, data, points)
        before = self.path.read_bytes()
        text = main("summary", "--out-dir", self.base, "--csv", self.export)
        self.assertEqual(before, self.path.read_bytes())
        self.assertIn("Decode tok/s", text)
        self.assertIn("Power (W)", text)
        self.assertIn("26,049 / 29,788 prompt tok", text)
        with self.export.open(encoding="utf-8-sig", newline="") as fh:
            result = next(csv.DictReader(fh))
        self.assertEqual(result["request_id"], "req-a")
        self.assertEqual(result["uncached_prompt_tokens"], "3739")
        self.assertEqual(float(result["moe_hit_rate_pct"]), 84.4)
        self.assertEqual(float(result["mtp_accept_pct"]), 86.5)
        self.assertEqual(float(result["tok_per_cycle"]), 4.65)
        self.assertEqual(float(result["prefill_seconds"]), 5)
        self.assertEqual(float(result["prefill_avg_system_watts"]), 117)
        self.assertEqual(float(result["decode_avg_system_watts"]), 90)
        self.assertGreater(float(result["joules_per_output_token"]), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
