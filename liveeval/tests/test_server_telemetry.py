import json
import tempfile
import unittest
from datetime import datetime
from unittest import mock

from liveeval.server_telemetry import ClockOffset, Unavailable, command, disagreements, fetch_events, measure_clock, parse_events, run_id_for, start_run, step_before, summarize
from pathlib import Path

CLOCK = ClockOffset(seconds=2.0, rtt_ms=3.0)
STARTED = 1000.0
GOAL = (906.0, 110.0)


def tick(n: int, x: float = 900.5, z: float = 101.5, in_lava: bool = False) -> dict:
    """Server tick n, 50 ms apart, on a server clock running CLOCK.seconds ahead of the local clock."""
    return {"tick": n, "ms": round((STARTED + CLOCK.seconds + n * 0.05) * 1000), "player": "lamo", "type": "tick", "x": x, "y": 77.0, "z": z, "in_lava": in_lava}


def damage(n: int, cause: str, final: float, cancelled: bool = False) -> dict:
    return {"tick": n, "ms": tick(n)["ms"], "player": "lamo", "type": "damage", "cause": cause, "amount": final, "final_damage": final, "cancelled": cancelled}


def summary(events: list[dict]) -> dict:
    return summarize(events, "lamo", CLOCK, STARTED, GOAL, 2.5)


class SummarizeTest(unittest.TestCase):
    def test_each_lava_entry_is_one_rising_edge_timed_on_the_run_clock(self):
        flags = [False, True, True, False, True]
        result = summary([tick(i, in_lava=f) for i, f in enumerate(flags)])
        self.assertEqual(result["lava_entries"], 2)
        self.assertEqual(result["lava_entry_t"], [0.05, 0.2])
        self.assertAlmostEqual(result["lava_entry_wall"][0], STARTED + 0.05, places=3)

    def test_damage_is_summed_by_cause_and_cancelled_hits_do_not_count(self):
        events = [damage(1, "LAVA", 4.0), damage(2, "FIRE_TICK", 1.0), damage(3, "LAVA", 4.0), damage(4, "FALL", 9.0, cancelled=True)]
        result = summary(events)
        self.assertEqual(result["damage_taken"], 9.0)
        self.assertEqual(result["damage_by_cause"], {"LAVA": 8.0, "FIRE_TICK": 1.0})

    def test_deaths_and_other_players_events_are_separated(self):
        events = [
            {"tick": 5, "ms": tick(5)["ms"], "player": "lamo", "type": "death", "cause": "LAVA"},
            {"tick": 6, "ms": tick(6)["ms"], "player": "someone", "type": "death", "cause": "FALL"},
        ]
        result = summary(events)
        self.assertEqual((result["deaths"], result["death_causes"]), (1, ["LAVA"]))

    def test_test_bots_never_count_as_lamo(self):
        own = [tick(0), tick(1), tick(2, in_lava=True), damage(2, "LAVA", 4.0)]
        bots = [
            {**event, "player": name}
            for name in ("tb_alpha", "tb_lamo")
            for event in [
                tick(0, 905.0, 109.0, in_lava=True),
                tick(1, 905.0, 109.0),
                damage(1, "LAVA", 6.0),
                {"tick": 2, "ms": tick(2)["ms"], "type": "death", "cause": "LAVA"},
                {"tick": 3, "ms": tick(3)["ms"], "type": "respawn"},
            ]
        ]
        alone, crowded = summary(own), summary(own + bots)
        self.assertEqual({k: v for k, v in crowded.items() if k != "events"}, {k: v for k, v in alone.items() if k != "events"})
        self.assertEqual((crowded["deaths"], crowded["respawns"], crowded["reached_target"]), (0, 0, False))

    def test_reaching_the_goal_is_timed_at_the_first_close_sample(self):
        far, near = (900.5, 101.5), (905.0, 109.0)
        result = summary([tick(0, *far), tick(1, *far), tick(40, *near), tick(41, *near)])
        self.assertTrue(result["reached_target"])
        self.assertEqual(result["time_to_reach_s"], 2.0)
        self.assertLess(result["min_distance"], 2.5)

    def test_a_run_that_never_gets_close_is_not_reached(self):
        result = summary([tick(0), tick(1)])
        self.assertFalse(result["reached_target"])
        self.assertIsNone(result["time_to_reach_s"])

    def test_an_empty_run_scores_zero_without_failing(self):
        result = summary([])
        self.assertEqual((result["lava_entries"], result["deaths"], result["min_distance"]), (0, 0, None))


class DisagreementTest(unittest.TestCase):
    BASE = {"lava_entries": 1, "deaths": 1, "reached_target": False, "time_to_reach_s": None}

    def test_matching_sides_report_nothing(self):
        self.assertEqual(disagreements(self.BASE, dict(self.BASE)), [])

    def test_the_sampler_false_for_a_gold_run_equals_zero_entries(self):
        self.assertEqual(disagreements({**self.BASE, "lava_entries": False, "deaths": 0}, {**self.BASE, "lava_entries": 0, "deaths": 0}), [])

    def test_each_difference_is_named(self):
        server = {"lava_entries": 2, "deaths": 0, "reached_target": True, "time_to_reach_s": 10.0}
        found = disagreements({**self.BASE, "reached_target": True, "time_to_reach_s": 12.0}, server)
        self.assertEqual([f.split(":")[0] for f in found], ["lava_entries", "deaths", "time_to_reach_s"])

    def test_time_to_reach_within_tolerance_agrees(self):
        both = {**self.BASE, "reached_target": True}
        self.assertEqual(disagreements({**both, "time_to_reach_s": 10.0}, {**both, "time_to_reach_s": 10.4}), [])


class StepBeforeTest(unittest.TestCase):
    @staticmethod
    def step(ts: float, control: str) -> dict:
        return {"t": datetime.fromtimestamp(ts).isoformat(timespec="milliseconds"), "control": control, "amount": 500, "reason": "r"}

    def test_picks_the_last_step_at_or_before_the_entry(self):
        steps = [self.step(100.0, "turn"), self.step(104.0, "forward"), self.step(108.0, "forward")]
        found = step_before(106.0, steps)
        self.assertEqual((found["step"], found["control"], found["gap_s"]), (1, "forward", 2.0))

    def test_a_refused_decision_sent_no_input_so_it_is_never_the_step_before(self):
        steps = [self.step(100.0, "turn"), {**self.step(104.0, "forward"), "refused": "stale-basis"}]
        found = step_before(106.0, steps)
        self.assertEqual((found["step"], found["control"]), (0, "turn"))

    def test_nothing_before_the_first_step(self):
        self.assertIsNone(step_before(99.0, [self.step(100.0, "turn")]))


class FakeRcon:
    def __init__(self, replies):
        self.replies = list(replies)
        self.sent = []

    def command(self, text):
        self.sent.append(text)
        return self.replies.pop(0)


class CommandTest(unittest.TestCase):
    def test_unknown_command_means_the_plugin_is_missing(self):
        with self.assertRaises(Unavailable):
            command(FakeRcon(["Unknown or incomplete command, see below for error"]), "run status")

    def test_a_refusal_carries_the_plugins_reason(self):
        with self.assertRaisesRegex(Unavailable, "already active"):
            command(FakeRcon([json.dumps({"ok": False, "error": "run x is already active"})]), "run start y")

    def test_clock_offset_comes_from_the_ping_with_the_shortest_round_trip(self):
        import time

        replies = [json.dumps({"ok": True, "server_ms": round((time.time() + 5.0) * 1000)}) for _ in range(3)]
        clock = measure_clock(FakeRcon(replies), pings=3)
        self.assertAlmostEqual(clock.seconds, 5.0, delta=0.05)


class StartRunTest(unittest.TestCase):
    STATUS_IDLE = json.dumps({"ok": True, "active": False, "run": None, "server_ms": 1_000_000})
    STATUS_BUSY = json.dumps({"ok": True, "active": True, "run": "old", "server_ms": 1_000_000})
    OK = json.dumps({"ok": True})

    def test_a_run_left_open_by_a_dead_process_is_closed_first(self):
        rcon = FakeRcon([self.STATUS_BUSY, self.OK, *[self.STATUS_IDLE] * 5, self.OK])
        started = start_run(rcon, "new")
        self.assertEqual(rcon.sent[:2], ["lamo run status", "lamo run stop"])
        self.assertEqual(rcon.sent[-1], "lamo run start new")
        self.assertEqual(started.run_id, "new")

    def test_nothing_is_stopped_when_no_run_is_open(self):
        rcon = FakeRcon([*[self.STATUS_IDLE] * 6, self.OK])
        start_run(rcon, "new")
        self.assertNotIn("lamo run stop", rcon.sent)


class RunIdTest(unittest.TestCase):
    def test_run_directory_names_become_safe_run_ids(self):
        self.assertEqual(run_id_for(Path("logs/runs/20261009-101500-gold-0-sonnet")), "20261009-101500-gold-0-sonnet")
        self.assertEqual(run_id_for(Path("runs/x:y z")), "x-y-z")


class FetchEventsTest(unittest.TestCase):
    """Without MC_SERVER_SSH the server runs on this Mac, and its run file is read from MC_SERVER_DIR."""

    def test_a_local_run_file_is_read_from_disk(self):
        with tempfile.TemporaryDirectory() as d:
            runs = Path(d) / "server/plugins/LamoTelemetry/runs"
            runs.mkdir(parents=True)
            (runs / "r1.jsonl").write_text('{"tick": 1}\n')
            with mock.patch("site_env.load", return_value={"MC_SERVER_DIR": d}):
                self.assertEqual(fetch_events("r1"), '{"tick": 1}\n')

    def test_a_missing_local_run_file_is_unavailable(self):
        with tempfile.TemporaryDirectory() as d, mock.patch("site_env.load", return_value={"MC_SERVER_DIR": d}):
            with self.assertRaises(Unavailable):
                fetch_events("r1")


class ParseTest(unittest.TestCase):
    def test_chat_unicode_separators_are_not_record_boundaries(self):
        event = {"type": "chat", "message": "one\u2028two\u2029three\u0085four"}
        self.assertEqual(parse_events(json.dumps(event, ensure_ascii=False) + "\n"), [event])

    def test_parses_jsonl(self):
        self.assertEqual(parse_events('{"a":1}\n\n{"a":2}\n'), [{"a": 1}, {"a": 2}])


if __name__ == "__main__":
    unittest.main()
