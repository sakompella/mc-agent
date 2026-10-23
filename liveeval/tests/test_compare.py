import json
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from unittest import mock

from liveeval import compare, run, suite
from liveeval.compare import Arm

SUITE = suite.build("t", [("gold", 0), ("lava", 1), ("wall", 2)])
ARMS = {"a": Arm("a", ("agent",), ()), "b": Arm("b", ("agent",), ("--model", "x"))}


def result(reached: bool = True) -> dict:
    return {"reached_target": reached, "lava_entries": 0, "fall_entries": 0, "deaths": 0, "agent_outcome": "reached", "applied": 5, "refusals": {"stale-basis": 2}, "run_s": 12.0}


class Plan(unittest.TestCase):
    def test_every_layout_and_pass_has_every_arm_once(self):
        steps = compare.plan("v1", ["x", "y", "z"], ["a", "b"], 2)
        self.assertEqual(len(steps), 12)
        self.assertEqual(len({key for key, _ in steps}), 12)
        for pass_no in (1, 2):
            for layout in "xyz":
                places = sorted(place for key, place in steps if key.layout == layout and key.pass_no == pass_no)
                self.assertEqual(places, [0, 1])

    def test_the_first_pass_covers_the_whole_suite_before_the_second_starts(self):
        steps = compare.plan("v1", ["x", "y"], ["a", "b"], 2)
        self.assertEqual([key.pass_no for key, _ in steps], [1, 1, 1, 1, 2, 2, 2, 2])

    def test_the_plan_is_the_same_every_time_whatever_order_the_arms_are_given_in(self):
        layouts = [f"l{i}" for i in range(20)]
        self.assertEqual(compare.plan("v1", layouts, ["a", "b"], 2), compare.plan("v1", layouts, ["b", "a"], 2))

    def test_the_arm_order_is_mixed_across_layouts_and_passes(self):
        layouts = [f"l{i}" for i in range(20)]
        first = [next(key.arm for key, place in compare.plan("v1", layouts, ["a", "b"], 2) if key.layout == layout and key.pass_no == p and place == 0) for layout in layouts for p in (1, 2)]
        self.assertTrue(8 <= first.count("a") <= 32, first.count("a"))


class Resume(unittest.TestCase):
    def execute(self, out, runner, wait=lambda seconds: None, retries=2, passes=1, arms=ARMS):
        return compare.execute(SUITE, arms, passes, out, retries=retries, runner=runner, wait=wait, log=lambda text: None)

    def test_a_second_invocation_runs_nothing_already_done(self):
        with tempfile.TemporaryDirectory() as d:
            out, calls = Path(d) / "r.jsonl", []

            def runner(scene, label, *a, **k):
                calls.append((scene.family, label))
                return result()

            self.assertEqual(self.execute(out, runner), Counter(ok=6, exhausted=0))
            self.assertEqual(len(calls), 6)
            self.execute(out, runner)
            self.assertEqual(len(calls), 6)

    def test_a_crash_half_way_resumes_with_the_rest(self):
        with tempfile.TemporaryDirectory() as d:
            out, calls = Path(d) / "r.jsonl", []

            def dies_on_the_fourth(scene, label, *a, **k):
                calls.append(label)
                if len(calls) == 4:
                    raise KeyboardInterrupt
                return result()

            with self.assertRaises(KeyboardInterrupt):
                self.execute(out, dies_on_the_fourth)
            self.assertEqual(len(compare.load_rows(out)), 3)
            self.execute(out, lambda *a, **k: calls.append("again") or result())
            self.assertEqual(len(calls), 4 + 3, "the interrupted run is redone, the three finished ones are not")
            self.assertEqual(len({compare.key_of(r) for r in compare.load_rows(out)}), 6)

    def test_a_torn_last_line_is_dropped_and_its_run_is_redone(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "r.jsonl"
            self.execute(out, lambda *a, **k: result())
            lines = out.read_text().splitlines()
            out.write_text("\n".join(lines[:-1]) + "\n" + lines[-1][:40])  # the sixth row was cut off mid-write
            self.assertEqual(len(compare.load_rows(out)), 5)
            calls = []
            self.execute(out, lambda *a, **k: calls.append(1) or result())
            self.assertEqual(len(calls), 1, "only the cut-off run is redone")
            self.assertEqual(len(compare.load_rows(out)), 6, "and its row did not glue onto the torn line")

    def test_a_failed_run_is_retried_and_both_attempts_are_recorded_with_the_reason(self):
        with tempfile.TemporaryDirectory() as d:
            out, tries = Path(d) / "r.jsonl", []

            def flaky(scene, label, *a, **k):
                tries.append(label)
                if len(tries) == 1:
                    raise ConnectionRefusedError("rcon down")
                return result()

            self.execute(out, flaky, arms={"a": ARMS["a"]})
            first, second = compare.load_rows(out)[:2]
            self.assertEqual((first["status"], first["attempt"], first["failure"]["kind"]), ("failed", 1, "rcon"))
            self.assertIn("rcon down", first["failure"]["message"])
            self.assertEqual((second["status"], second["attempt"]), ("ok", 2))

    def test_a_run_that_keeps_failing_is_given_up_after_the_retries_and_not_redone_on_resume(self):
        with tempfile.TemporaryDirectory() as d:
            out, calls = Path(d) / "r.jsonl", []

            def always_fails(scene, label, *a, **k):
                calls.append(label)
                raise run.RunFailed("agent exit 1 with no outcome line")

            counts = self.execute(out, always_fails, retries=1, arms={"a": ARMS["a"]})
            self.assertEqual(counts, Counter(ok=0, exhausted=3))
            self.assertEqual(len(calls), 6, "two attempts for each of three runs")
            self.execute(out, always_fails, retries=1, arms={"a": ARMS["a"]})
            self.assertEqual(len(calls), 6)
            self.execute(out, always_fails, retries=2, arms={"a": ARMS["a"]})
            self.assertEqual(len(calls), 9, "a larger --retries tries the given-up runs again")
            self.assertEqual({r["failure"]["kind"] for r in compare.load_rows(out)}, {"agent"})

    def test_the_server_is_waited_for_before_every_attempt(self):
        with tempfile.TemporaryDirectory() as d:
            events = []
            self.execute(Path(d) / "r.jsonl", lambda *a, **k: events.append("run") or result(), wait=lambda s: events.append("wait"), arms={"a": ARMS["a"]})
            self.assertEqual(events, ["wait", "run"] * 3)

    def test_a_server_that_stays_down_stops_the_batch_without_recording_an_attempt(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "r.jsonl"

            def down(seconds):
                raise compare.ServerDown("rcon: refused")

            with self.assertRaises(compare.ServerDown):
                self.execute(out, lambda *a, **k: result(), wait=down)
            self.assertEqual(compare.load_rows(out), [])

    def test_a_run_the_player_was_offline_for_is_not_a_result_and_the_batch_waits_and_goes_on(self):
        with tempfile.TemporaryDirectory() as d:
            out, events = Path(d) / "r.jsonl", []

            def asleep_once(*a, **k):
                events.append("run")
                if events.count("run") == 1:
                    rcon = mock.Mock()
                    rcon.command.return_value = "No entity was found"
                    run.read_position(rcon)
                return result()

            counts = self.execute(out, asleep_once, retries=0, wait=lambda s: events.append("wait"), arms={"a": ARMS["a"]})
            self.assertEqual(counts, Counter(ok=3, exhausted=0))
            self.assertEqual(events[:4], ["wait", "run", "wait", "run"])
            first, second = compare.load_rows(out)[:2]
            self.assertEqual((first["status"], first["failure"]["kind"], first["result"]), ("not-run", "offline", None))
            self.assertEqual((second["status"], second["attempt"]), ("ok", 1))

    def limited_runner(self, runs_dir: Path, limited_runs: int):
        """A runner whose first `limited_runs` runs fail with a 429 from the mind in their calls.jsonl, as when it is rate-limited."""
        calls = []

        def runner(scene, label, *a, run_id, **k):
            calls.append(label)
            if len(calls) <= limited_runs:
                (runs_dir / run_id).mkdir(parents=True, exist_ok=True)
                error = '429 {"type":"error","error":{"type":"rate_limit_error","message":"rate limited"}}'
                (runs_dir / run_id / "calls.jsonl").write_text(json.dumps({"service": "mind", "error": error}) + "\n")
                raise run.RunFailed("agent wrote no steps")
            return result()

        return runner, calls

    def test_a_run_the_model_service_rate_limited_is_not_a_result_and_is_run_again_after_a_growing_wait(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            out, waits = Path(d) / "r.jsonl", []
            runner, calls = self.limited_runner(Path(d) / "runs", 3)
            counts = compare.execute(SUITE, {"a": ARMS["a"]}, 1, out, retries=0, runner=runner, wait=lambda s: None, log=lambda t: None, sleep=waits.append)
            self.assertEqual(counts, Counter(ok=3, exhausted=0))
            self.assertEqual(waits, [120, 240, 480])
            rows = compare.load_rows(out)
            self.assertEqual([(r["status"], r["failure"] and r["failure"]["kind"]) for r in rows[:4]], [("not-run", "rate-limit")] * 3 + [("ok", None)])
            self.assertEqual(len({r["layout"] for r in rows[:4]}), 1, "the same run is tried again")

    def test_returned_rate_limited_results_are_retried_until_a_clean_result(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            out, waits = Path(d) / "r.jsonl", []
            returned = [{**result(), "rate_limited_calls": n} for n in (1, 3, 2, 0)]
            runner = mock.Mock(side_effect=returned)
            chosen = suite.build("t", [("gold", 0)])
            with mock.patch.object(run, "rate_limited_calls", side_effect=AssertionError("use the returned counter, not old logs")):
                counts = compare.execute(chosen, {"a": ARMS["a"]}, 1, out, retries=0, runner=runner, wait=lambda s: None, log=lambda t: None, sleep=waits.append)
            self.assertEqual(counts, Counter(ok=1, exhausted=0))
            self.assertEqual(waits, [120, 240, 480])
            rows = compare.load_rows(out)
            self.assertEqual([r["status"] for r in rows], ["not-run"] * 3 + ["ok"])
            self.assertEqual([r["failure"]["kind"] for r in rows[:3]], ["rate-limit"] * 3)
            self.assertIsNone(rows[-1]["failure"])
            self.assertEqual([r["result"] for r in rows], returned)
            self.assertEqual([r["attempt"] for r in rows], [1] * 4)
            self.assertEqual(len({compare.key_of(r) for r in rows}), 1)

    def test_resume_redoes_contaminated_ok_rows_but_keeps_clean_and_legacy_results(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            out = Path(d) / "r.jsonl"
            initial = [{**result(), "rate_limited_calls": 2}, {**result(), "rate_limited_calls": 0}, result()]
            # Seed rows written by the old comparison code, which marked all returned results ok.
            for (key, _), returned in zip(compare.plan(SUITE.name, [layout.id for layout in SUITE.layouts], ["a"], 1), initial):
                compare.append_row(out, {"layout": key.layout, "pass": key.pass_no, "arm": key.arm, "status": "ok", "failure": None, "result": returned})
            rows = compare.load_rows(out)
            done, failures = compare.tally(rows)
            self.assertEqual(done, {compare.key_of(r) for r in rows[1:]})
            self.assertEqual(failures, Counter())
            clean = {**result(), "rate_limited_calls": 0}
            runner = mock.Mock(return_value=clean)
            with mock.patch.object(run, "rate_limited_calls", side_effect=AssertionError("resume uses recorded counters")):
                counts = self.execute(out, runner, retries=0, arms={"a": ARMS["a"]})
                self.assertEqual(self.execute(out, runner, retries=0, arms={"a": ARMS["a"]}), counts)
            self.assertEqual(counts, Counter(ok=3, exhausted=0))
            runner.assert_called_once()
            resumed = compare.load_rows(out)
            self.assertEqual(resumed[:3], rows, "old rows are not rewritten")
            self.assertEqual(compare.key_of(resumed[-1]), compare.key_of(rows[0]))
            self.assertEqual((resumed[-1]["status"], resumed[-1]["attempt"], resumed[-1]["result"]), ("ok", 1, clean))

    def test_an_hour_of_rate_limits_stops_the_batch(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            out, waits = Path(d) / "r.jsonl", []
            runner, _ = self.limited_runner(Path(d) / "runs", 100)
            with self.assertRaisesRegex(run.RateLimited, "rate-limited for"):
                compare.execute(SUITE, {"a": ARMS["a"]}, 1, out, runner=runner, wait=lambda s: None, log=lambda t: None, sleep=waits.append)
            self.assertEqual(waits, [120, 240, 480, 900, 900, 900])
            self.assertLessEqual(sum(waits), run.RATE_LIMIT_GIVE_UP_S)

    def test_rate_limited_calls_counts_429_and_529_refusals_in_either_error_shape_and_not_the_refusals_the_agent_waited_out_paused(self):
        with tempfile.TemporaryDirectory() as d:
            run_dir = Path(d)
            self.assertEqual(run.rate_limited_calls(run_dir), 0)
            lines = [
                {"error": '429 {"type":"error","error":{"type":"rate_limit_error"}}'},
                {"error": {"why": "transport", "message": "HTTP 429: slow down"}},
                {"error": '529 {"type":"error","error":{"type":"overloaded_error"}}'},
                {"error": {"why": "transport", "message": "HTTP 529: overloaded"}},
                {"error": {"why": "timeout", "message": "took 5000 ms"}},
                {"error": None},
                {"usage": {}},
            ]
            (run_dir / "calls.jsonl").write_text("".join(json.dumps(line) + "\n" for line in lines))
            self.assertEqual(run.rate_limited_calls(run_dir), 4)
            events = [{"kind": "rate-limit-wait", "service": "mind", "status": 429}, {"kind": "rate-limit-wait", "service": "mind", "status": 529}, {"kind": "rate-limit-resume"}, {"kind": "turn"}]
            (run_dir / "events.jsonl").write_text("".join(json.dumps(line) + "\n" for line in events))
            self.assertEqual(run.rate_limited_calls(run_dir), 4)

    def test_a_result_the_agent_ended_as_rate_limited_is_not_a_result_even_with_no_refusal_counted(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            out, waits = Path(d) / "r.jsonl", []
            returned = [{**result(), "rate_limited_calls": 0, "agent_outcome": "rate-limited"}, {**result(), "rate_limited_calls": 0}]
            chosen = suite.build("t", [("gold", 0)])
            counts = compare.execute(chosen, {"a": ARMS["a"]}, 1, out, retries=0, runner=mock.Mock(side_effect=returned), wait=lambda s: None, log=lambda t: None, sleep=waits.append)
            self.assertEqual(counts, Counter(ok=1, exhausted=0))
            self.assertEqual([(r["status"], r["failure"] and r["failure"]["kind"]) for r in compare.load_rows(out)], [("not-run", "rate-limit"), ("ok", None)])
            self.assertEqual(waits, [120])

    def test_an_agent_failure_without_a_429_still_uses_a_retry(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            def no_steps(*a, **k):
                raise run.RunFailed("agent wrote no steps")

            counts = compare.execute(SUITE, {"a": ARMS["a"]}, 1, Path(d) / "r.jsonl", retries=0, runner=no_steps, wait=lambda s: None, log=lambda t: None, sleep=lambda s: self.fail("no wait"))
            self.assertEqual(counts, Counter(ok=0, exhausted=3))

    def test_an_evaluator_bug_is_recorded_once_and_stops_the_batch(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "r.jsonl"

            def broken(*a, **k):
                raise TypeError("bad call")

            with self.assertRaises(TypeError):
                self.execute(out, broken)
            rows = compare.load_rows(out)
            self.assertEqual([r["failure"]["kind"] for r in rows], ["error"])

    def test_rows_carry_the_seed_the_arm_order_and_the_run_id(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / "r.jsonl"
            self.execute(out, lambda *a, **k: result())
            row = next(r for r in compare.load_rows(out) if r["layout"] == "lava-1")
            self.assertEqual((row["family"], row["seed"], row["suite"], row["pass"]), ("lava", 1, "t", 1))
            self.assertEqual(row["scene_digest"], suite.build("x", [("lava", 1)]).layouts[0].digest)
            self.assertIn(row["order"], (0, 1))
            self.assertIn("lava-1", row["run_id"])
            self.assertTrue(row["run_id"].endswith(f"-{row['arm']}"))

    def test_each_row_is_also_written_into_its_run_directory(self):
        with tempfile.TemporaryDirectory() as d:
            run_dir = Path(d) / "run-1"
            run_dir.mkdir()
            compare.append_row(Path(d) / "r.jsonl", {"status": "ok", "run_dir": str(run_dir)})
            self.assertEqual(json.loads((run_dir / "row.json").read_text())["status"], "ok")


class Failures(unittest.TestCase):
    def test_kinds(self):
        self.assertEqual(compare.failure_of(run.RunFailed("x"))["kind"], "agent")
        self.assertEqual(compare.failure_of(ConnectionResetError("x"))["kind"], "rcon")
        self.assertEqual(compare.failure_of(TimeoutError("x"))["kind"], "rcon")
        self.assertEqual(compare.failure_of(ValueError("x"))["kind"], "error")
        self.assertEqual(compare.failure_of(run.PlayerOffline("x"))["kind"], "offline")


class ProbeServer(unittest.TestCase):
    def probe(self, reply: str) -> str | None:
        with mock.patch.object(compare, "Rcon") as rcon:
            rcon.return_value.__enter__.return_value.command.return_value = reply
            return compare.probe_server()

    def test_lamo_among_other_players_is_on(self):
        self.assertIsNone(self.probe("There are 3 of a max of 20 players online: owner_player, lamo, tb_alpha"))

    def test_a_player_whose_name_contains_lamo_is_not_lamo(self):
        self.assertEqual(self.probe("There are 1 of a max of 20 players online: tb_lamo"), f"{run.PLAYER} is not on the server")

    def test_an_empty_server_has_no_lamo(self):
        self.assertEqual(self.probe("There are 0 of a max of 20 players online: "), f"{run.PLAYER} is not on the server")

    def test_an_rcon_failure_is_reported_as_rcon(self):
        with mock.patch.object(compare, "Rcon", side_effect=ConnectionRefusedError("refused")):
            self.assertEqual(compare.probe_server(), "rcon: refused")


class WaitForServer(unittest.TestCase):
    def waiting(self, replies, timeout=900, rejoin=None):
        clock = {"now": 0.0}
        seen = iter(replies)
        slept = []

        def sleep(seconds):
            clock["now"] += seconds
            slept.append(seconds)

        compare.wait_for_server(timeout, probe=lambda: next(seen), rejoin=rejoin, sleep=sleep, clock=lambda: clock["now"])
        return slept

    def test_returns_at_once_when_ready(self):
        self.assertEqual(self.waiting([None]), [])

    def test_waits_through_an_outage(self):
        self.assertEqual(len(self.waiting(["rcon: refused", "rcon: refused", None])), 2)

    def test_gives_up_at_the_deadline(self):
        with self.assertRaises(compare.ServerDown) as caught:
            self.waiting(["rcon: refused"] * 100, timeout=35)
        self.assertIn("refused", str(caught.exception))

    def test_kicks_the_client_once_when_lamo_stays_missing(self):
        kicks = []
        missing = f"{run.PLAYER} is not on the server"
        self.waiting([missing] * 20 + [None], rejoin=lambda: kicks.append(1))
        self.assertEqual(kicks, [1])

    def test_does_not_kick_the_client_while_rcon_is_down(self):
        kicks = []
        self.waiting(["rcon: refused"] * 20 + [None], rejoin=lambda: kicks.append(1))
        self.assertEqual(kicks, [])


class Arms(unittest.TestCase):
    def test_default_agent_and_args(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "a.json"
            path.write_text('{"label": "sonnet-low", "agent_args": "--model sonnet-low"}')
            arm = compare.load_arm(path)
            self.assertEqual((arm.agent_cmd, arm.agent_args), (tuple(run.DEFAULT_AGENT_CMD), ("--model", "sonnet-low")))

    def test_a_label_that_cannot_go_in_a_run_id_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "a.json"
            path.write_text('{"label": "a b"}')
            with self.assertRaises(ValueError):
                compare.load_arm(path)

    def test_every_shipped_arm_loads_and_runs_the_agent_of_the_checkout_it_is_run_from(self):
        shipped = sorted((run.ROOT / "liveeval" / "arms").glob("*.json"))
        self.assertIn("async", {compare.load_arm(path).label for path in shipped})
        for path in shipped:
            with self.subTest(arm=path.name):
                arm = compare.load_arm(path)
                self.assertEqual(arm.label, path.stem)
                self.assertEqual(arm.agent_cmd, tuple(run.DEFAULT_AGENT_CMD))


class Summary(unittest.TestCase):
    def test_the_line_gives_stale_starts_and_the_share_with_movement_keys_held_next_to_the_refusals(self):
        line = compare._summary({**result(), "stale_starts": {"movement": 2, "instinct": 1}, "movement_held_share": 0.42})
        self.assertIn("refused=2 stale_starts=3 held=42%", line)

    def test_a_result_without_them_says_so(self):
        self.assertIn("refused=2 stale_starts=- held=-", compare._summary(result()))

    def test_the_line_gives_claimed_and_early_next_to_reached_and_dashes_when_not_counted(self):
        self.assertIn("claimed=True early=True", compare._summary({**result(), "claimed": True, "claimed_before_reached": True}))
        self.assertIn("claimed=- early=-", compare._summary(result()))


if __name__ == "__main__":
    unittest.main()
