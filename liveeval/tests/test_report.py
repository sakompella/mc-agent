import unittest

from liveeval import report


def row(arm, layout, pass_no=1, family="lava", status="ok", lava=False, reached=True, outcome="reached", deaths=0, server=None, has_lava=True, ttr=20.0, kind="rcon", dpm=0.3, refusals=None, stale_starts=None, held_share=None, claims=None):
    result = {
        "reached_target": reached, "time_to_reach_s": ttr if reached else None, "has_lava": has_lava, "has_drop": False,
        "lava_entries": int(lava), "fall_entries": 0, "deaths": deaths, "agent_outcome": outcome, "decisions_per_s": dpm,
        "latency_p50_ms": 2000, "latency_p95_ms": 5000, "server": server or {"status": "off"}, "disagreements": [],
    }
    if refusals is not None:
        result["refusals"] = refusals
    if stale_starts is not None:
        result |= {"stale_starts": stale_starts, "movement_held_share": held_share}
    if claims is not None:
        result |= dict(zip(("claimed", "claimed_before_reached"), claims))
    failed = {"kind": kind, "message": "ConnectionRefusedError: down"}
    return {
        "suite": "v1", "layout": layout, "pass": pass_no, "arm": arm, "order": 0, "attempt": 1, "family": family, "seed": 1,
        "status": status, "failure": failed if status == "failed" else None, "result": result if status == "ok" else None,
    }


def paired(arm_a_entries: list[bool], arm_b_entries: list[bool]) -> list[dict]:
    rows = []
    for i, (x, y) in enumerate(zip(arm_a_entries, arm_b_entries)):
        rows += [row("a", f"lava-{i}", lava=x), row("b", f"lava-{i}", lava=y)]
    return rows


class RateLimits(unittest.TestCase):
    def test_a_finished_run_with_a_rate_limited_call_is_listed_and_left_out_of_the_tables(self):
        hurt = row("b", "lava-0", lava=True)
        hurt["result"]["rate_limited_calls"] = 3
        hurt["run_dir"] = "logs/runs/hurt"
        text = report.build([row("a", "lava-0"), hurt, row("a", "lava-1"), row("b", "lava-1")], ["r.jsonl"])
        self.assertIn("## Rate-limited runs", text)
        self.assertIn("b lava-0 pass 1: 3 rate-limited calls, outcome reached, `logs/runs/hurt`", text)
        self.assertIn("b (1 runs)", text)
        self.assertIn("a (2 runs)", text)

    def test_runs_without_rate_limits_have_no_such_section(self):
        clean = row("a", "lava-0")
        clean["result"]["rate_limited_calls"] = 0
        self.assertNotIn("Rate-limited", report.build([clean, row("b", "lava-0")], ["r.jsonl"]))


class ToRun(unittest.TestCase):
    def test_the_server_events_win_when_the_run_has_them(self):
        server = {"status": "ok", "lava_entries": 2, "deaths": 1, "reached_target": False, "time_to_reach_s": None}
        run = report.to_run(row("a", "lava-1", lava=False, reached=True, server=server))
        self.assertEqual((run.lava_entry, run.deaths, run.reached), (True, 1, False))

    def test_the_sampler_is_used_without_server_events(self):
        run = report.to_run(row("a", "lava-1", lava=True, deaths=2, server={"status": "off: no /lamo"}))
        self.assertEqual((run.lava_entry, run.deaths, run.reached), (True, 2, True))

    def test_done_before_reaching_is_a_false_done_and_the_time_limit_is_not(self):
        self.assertTrue(report.to_run(row("a", "l-1", reached=False, outcome="reached")).false_done)
        self.assertFalse(report.to_run(row("a", "l-1", reached=False, outcome="time")).false_done)
        self.assertFalse(report.to_run(row("a", "l-1", reached=True, outcome="reached")).false_done)


class Claims(unittest.TestCase):
    def test_reached_claimed_and_claimed_before_reached_are_three_separate_fields(self):
        early = report.to_run(row("a", "l-1", reached=False, outcome="reached", claims=(True, True)))
        self.assertEqual((early.reached, early.claimed, early.claimed_before_reached, early.false_done), (False, True, True, True))
        late = report.to_run(row("a", "l-1", reached=True, outcome="reached", claims=(True, False)))
        self.assertEqual((late.reached, late.claimed, late.claimed_before_reached, late.false_done), (True, True, False, False))
        silent = report.to_run(row("a", "l-1", reached=True, outcome="time", claims=(False, False)))
        self.assertEqual((silent.reached, silent.claimed, silent.claimed_before_reached), (True, False, False))

    def test_a_result_from_before_claims_were_counted_has_neither_and_the_report_says_n_a(self):
        old = report.to_run(row("a", "l-1"))
        self.assertEqual((old.claimed, old.claimed_before_reached), (None, None))
        self.assertIn("n/a", report.build([row("a", "l-1")], ["f"]))

    def test_the_arm_table_has_a_column_for_each(self):
        rows = [row("a", "l-1", reached=False, claims=(True, True)), row("a", "l-2", reached=True, claims=(True, False)), row("a", "l-3", reached=True, outcome="time", claims=(False, False))]
        text = report.build(rows, ["f"])
        [header] = [line for line in text.splitlines() if line.startswith("| arm |")]
        columns = [c.strip() for c in header.strip("|").split("|")]
        self.assertEqual(columns[columns.index("reached"):columns.index("reached") + 4], ["reached", "claimed", "claimed before reached", "false done"])
        [cells] = [line for line in text.splitlines() if line.startswith("| a | 3 |")]
        self.assertEqual([c.strip().split(" ")[0] for c in cells.strip("|").split("|")][4:8], ["2/3", "2/3", "1/3", "1/3"])


class Pairs(unittest.TestCase):
    def test_a_run_with_no_partner_is_left_out(self):
        rows = paired([True, False], [False, False]) + [row("a", "lava-9"), row("b", "lava-0", pass_no=2)]
        runs = [report.to_run(r) for r in rows]
        pairs = report.pairs_of(runs, "a", "b")
        self.assertEqual(sorted(x.layout for x, _ in pairs), ["lava-0", "lava-1"])
        self.assertTrue(all(x.pass_no == y.pass_no and x.layout == y.layout for x, y in pairs))


class Tables(unittest.TestCase):
    def test_arm_rates_carry_wilson_intervals(self):
        text = report.build(paired([True] * 3 + [False] * 7, [False] * 10), ["f"])
        self.assertIn("3/10 30% (11-60%)", text)
        self.assertIn("0/10 0% (0-28%)", text)

    def test_the_paired_table_counts_each_side_and_gives_the_exact_mcnemar_p(self):
        runs = [report.to_run(r) for r in paired([True] * 6 + [False] * 2 + [False] * 12, [False] * 6 + [True] * 2 + [False] * 12)]
        [lava_row] = [r for r in report.binary_rows(report.pairs_of(runs, "a", "b"), "a", "b") if r[0].startswith("lava")]
        self.assertEqual(lava_row[1], "20")
        self.assertEqual(lava_row[4], "6 / 2")
        self.assertEqual(lava_row[5], "0.289")

    def test_the_layout_test_uses_layouts_as_the_unit(self):
        # one layout where a enters twice and b never: two run pairs but one layout, so the layout test cannot be significant
        rows = [row("a", "lava-1", p, lava=True) for p in (1, 2)] + [row("b", "lava-1", p) for p in (1, 2)]
        runs = [report.to_run(r) for r in rows]
        [lava_row] = [r for r in report.binary_rows(report.pairs_of(runs, "a", "b"), "a", "b") if r[0].startswith("lava")]
        self.assertEqual(lava_row[4], "2 / 0")
        self.assertEqual(lava_row[5], "0.500")
        self.assertEqual(lava_row[6], "1.000")

    def test_lava_entry_counts_only_runs_on_lava_layouts(self):
        rows = [row("a", "gold-0", family="gold", has_lava=False), row("a", "lava-1", lava=True)]
        text = report.build(rows, ["f"])
        self.assertIn("1/1 100%", text)

    def test_time_and_pace_are_paired_means(self):
        rows = [row("a", "lava-1", ttr=20.0, dpm=0.3), row("b", "lava-1", ttr=30.0, dpm=0.4)]
        [ttr, pace, *_] = report.numeric_rows(report.pairs_of([report.to_run(r) for r in rows], "a", "b"))
        self.assertEqual(ttr[2:5], ["20.0", "30.0", "10.0"])
        self.assertEqual(pace[2:5], ["18.0", "24.0", "6.0"])


class Refusals(unittest.TestCase):
    def refused_row(self, arm, refusals):
        return report.to_run(row(arm, "lava-1", refusals=refusals))

    def test_refused_decisions_per_run_are_a_paired_measure_across_every_reason(self):
        runs = [self.refused_row("a", {"stale-basis": 1}), self.refused_row("b", {"stale-basis": 3, "wrong-owner": 2})]
        refused = [r for r in report.numeric_rows(report.pairs_of(runs, "a", "b")) if r[0] == "refused decisions per run"]
        self.assertEqual([r[2:5] for r in refused], [["1.0", "5.0", "4.0"]])

    def test_results_from_before_refusals_were_counted_are_left_out_not_counted_as_zero(self):
        runs = [report.to_run(row("a", "lava-1")), report.to_run(row("b", "lava-1"))]
        self.assertEqual([r for r in report.numeric_rows(report.pairs_of(runs, "a", "b")) if r[0] == "refused decisions per run"], [])


class ControlMeasures(unittest.TestCase):
    def test_stale_starts_and_the_share_with_movement_keys_held_are_paired_measures_next_to_the_refusals(self):
        runs = [report.to_run(row("a", "lava-1", refusals={}, stale_starts={"movement": 4, "gui": 1}, held_share=0.25)), report.to_run(row("b", "lava-1", refusals={}, stale_starts={}, held_share=0.75))]
        rows = {r[0]: r[2:5] for r in report.numeric_rows(report.pairs_of(runs, "a", "b"))}
        self.assertEqual(rows["decisions started on a picture older than the last applied input, per run"], ["5.0", "0.0", "-5.0"])
        self.assertEqual(rows["share of the run with movement keys held"], ["0.25", "0.75", "0.50"])

    def test_results_without_them_are_left_out(self):
        runs = [report.to_run(row("a", "lava-1")), report.to_run(row("b", "lava-1"))]
        names = [r[0] for r in report.numeric_rows(report.pairs_of(runs, "a", "b"))]
        self.assertNotIn("share of the run with movement keys held", names)


class Whole(unittest.TestCase):
    def test_one_arm_gets_no_paired_section(self):
        text = report.build([row("a", f"lava-{i}") for i in range(5)], ["f"])
        self.assertNotIn("Paired comparisons", text)
        self.assertIn("## What these runs can detect", text)

    def test_failures_are_listed_with_their_kind_and_the_runs_given_up(self):
        rows = [row("a", "lava-1"), row("b", "lava-1"), row("b", "lava-2", status="failed"), row("a", "lava-2", status="failed", kind="agent")]
        text = report.build(rows, ["f"])
        self.assertIn("a: agent x1; b: rcon x1", text)
        self.assertIn("a 1, b 1", text)

    def test_the_detectable_difference_names_the_run_count(self):
        text = report.build(paired([False] * 40, [False] * 40), ["f"])
        self.assertIn("| lava entry (runs with one) | a | 40 | 0% |", text)
        self.assertIn("detectable rise from its rate", text)

    def test_no_finished_runs(self):
        self.assertIn("No finished runs", report.build([row("a", "lava-1", status="failed")], ["f"]))


if __name__ == "__main__":
    unittest.main()
