import json
import tempfile
import unittest
from pathlib import Path

from liveeval import run


def applied(control="forward", latency=900, age=50) -> dict:
    return {"frame_age_ms": age, "latency_ms": latency, "usage": None, "control": control, "timeout": False, "dropped_stale": False, "error": None, "refused": None}


def refused(reason: str, control="forward", latency=900, age=50) -> dict:
    return {**applied(control, latency, age), "dropped_stale": reason in ("stale-basis", "intervening-input"), "refused": reason}


def stats_of(lines: list[dict]) -> dict:
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "steps.jsonl"
        log.write_text("".join(json.dumps(line) + "\n" for line in lines))
        return run.log_stats(str(log))


class LogStatsRefusals(unittest.TestCase):
    LINES = [applied(), applied(), applied(), refused("intervening-input"), refused("intervening-input"), refused("stale-basis"), refused("wrong-owner")]

    def test_refusals_are_counted_by_reason_and_stale_drops_are_the_ones_that_mean_the_world_changed(self):
        stats = stats_of(self.LINES)
        self.assertEqual(stats["refusals"], {"intervening-input": 2, "stale-basis": 1, "wrong-owner": 1})
        self.assertEqual(stats["stale_drops"], 3)

    def test_applied_and_decisions_split_the_lines(self):
        stats = stats_of(self.LINES)
        self.assertEqual((stats["applied"], stats["decisions"]), (3, 7))

    def test_a_refused_respawn_is_not_a_respawn(self):
        stats = stats_of([applied("respawn"), refused("intervening-input", "respawn"), applied()])
        self.assertEqual(stats["respawns"], 1)

    def test_the_slow_replies_that_went_stale_count_in_the_latency_percentiles(self):
        stats = stats_of([applied(latency=800)] * 9 + [refused("stale-basis", latency=4000)] * 10)
        self.assertEqual(stats["latency_p95_ms"], 4000)

    def test_a_log_from_before_refusals_were_written_reads_as_all_applied(self):
        old = [{k: v for k, v in applied().items() if k != "refused"} for _ in range(4)]
        stats = stats_of(old)
        self.assertEqual((stats["applied"], stats["decisions"], stats["refusals"], stats["stale_drops"]), (4, 4, {}, 0))


def event_line(body: dict) -> dict:
    return {"t": "2026-10-16T10:00:00Z", "kind": body["kind"], "event": body}


def started(at: float, path: str, received: float, age: float) -> dict:
    return event_line({"kind": "decision-started", "at": at, "basis": {"path": path}, "observation": {"receivedAt": received, "captureAgeUpperMs": age}})


def running(at: float, action: str, intent: str = "move") -> dict:
    return event_line({"kind": "action", "at": at, "action": action, "state": {"kind": "running", "action": {"id": action, "proposal": {"intent": {"kind": intent}}}}})


def ended(at: float, action: str) -> dict:
    return event_line({"kind": "action", "at": at, "action": action, "state": {"kind": "terminal", "id": action}})


def boot(at: float) -> dict:
    return event_line({"kind": "boot", "at": at})


def control_of(lines: list[dict]) -> dict:
    with tempfile.TemporaryDirectory() as d:
        events = Path(d) / "events.jsonl"
        events.write_text("".join(json.dumps(line) + "\n" for line in lines) + json.dumps({"t": "x", "kind": "refused", "path": "movement", "reason": "stale-basis"}) + "\n")
        return run.control_stats(events)


class ControlStats(unittest.TestCase):
    def test_a_decision_started_on_a_picture_taken_before_the_last_applied_input_is_counted_for_its_path(self):
        stats = control_of([
            started(1000, "movement", received=990, age=40),
            running(1200, "a1"),
            started(1300, "movement", received=1250, age=100),
            started(1400, "instinct", received=1390, age=50),
            started(1500, "gui", received=1450, age=300),
        ])
        self.assertEqual(stats["stale_starts"], {"movement": 1, "gui": 1})

    def test_movement_keys_count_from_first_application_to_the_end_and_overlapping_holds_once(self):
        stats = control_of([
            running(1000, "a1", "move"), running(1500, "a2", "drive"), ended(1520, "a1"), ended(3000, "a2"),
            running(4000, "a3", "look"), ended(4100, "a3"),
            running(5000, "a4", "hold-interaction"), ended(6000, "a4"),
        ])
        self.assertAlmostEqual(stats["movement_held_s"], 2.0)

    def test_a_restart_starts_the_clock_afresh_and_closes_what_the_old_process_held_at_its_last_event(self):
        stats = control_of([running(1000, "a1"), started(1600, "movement", received=1500, age=0), boot(10), started(50, "movement", received=40, age=0), running(100, "b1"), ended(600, "b1")])
        self.assertEqual(stats["stale_starts"], {})
        self.assertAlmostEqual(stats["movement_held_s"], 1.1)

    def test_an_agent_that_writes_no_events_has_no_numbers(self):
        self.assertEqual(run.control_stats(Path("/no/such/events.jsonl")), {"stale_starts": None, "movement_held_s": None})


if __name__ == "__main__":
    unittest.main()
