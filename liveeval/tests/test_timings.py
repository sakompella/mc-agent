import json
import tempfile
import unittest
from pathlib import Path

from liveeval import report, timings


def write(path: Path, rows: list[dict]) -> None:
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))


def started(decision: str, at: int, received: int, age: int, path: str = "instinct", mode: str = "cruise", frame: str = "aa") -> dict:
    observation = {"receivedAt": received, "captureAgeUpperMs": age, "image": {"sha256": frame}}
    return {"kind": "decision-started", "event": {"kind": "decision-started", "decision": decision, "basis": {"path": path, "actionMode": mode}, "observation": observation, "at": at}}


def event(kind: str, at: int, **fields) -> dict:
    return {"kind": kind, "event": {"kind": kind, "at": at, **fields}}


def running(action: str, at: int, issued: int, applied: int) -> dict:
    return event("action", at, action=action, state={"kind": "running", "action": {"issuedAt": issued}, "appliedAt": applied, "appliedLocal": at})


class Timings(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())

    def test_decide_frame_age_and_apply_come_from_the_events_and_each_boot_starts_afresh(self):
        write(self.dir / "events.jsonl", [
            event("boot", 0),
            started("d1", 1000, 950, 120),
            {"kind": "say", "text": "no event here"},
            event("decision-returned", 1600, decision="d1"),
            event("decision-returned", 1700, decision="d1"),  # only the first answer counts
            started("d2", 2000, 1990, 100, path="movement"),
            running("act1", 1700, 1610, 1650),
            running("act1", 1800, 1610, 1650),  # the same action again is not another input
            event("boot", 0),
            started("d1", 100, 90, 50),
            event("decision-failed", 400, decision="d1"),
        ])
        got = timings.samples(self.dir)
        self.assertEqual(got["decide instinct"], [600, 300])
        self.assertEqual(got["frame age at decide instinct"], [170, 60])
        self.assertEqual(got["frame age at decide movement-review"], [110])
        self.assertNotIn("decide movement-review", got)
        self.assertEqual((got["apply"], got["apply ack"]), ([40], [90]))

    def test_trace_spans_are_split_into_their_parts_and_the_network_is_the_body_time_less_the_bridge(self):
        write(self.dir / "timings.jsonl", [
            {"span": "frame", "at": 1, "ms": 30, "headers_ms": 12, "body_ms": 20, "reads_ms": 10, "bridge": {"encode": 8, "serve": 9}},
            {"span": "frame", "at": 2, "ms": 5, "headers_ms": 4, "body_ms": None, "reads_ms": 0, "bridge": None},
            {"span": "model", "at": 3, "ms": 700, "service": "instinct-decider", "queue_ms": 2, "headers_ms": 650, "first_byte_ms": 690},
            {"span": "input", "at": 4, "ms": 41, "kind": "hold", "bridge": {"serve": 0.3}},
            {"span": "tick", "at": 4, "ms": 33, "seq": 2},
        ])
        got = timings.samples(self.dir)
        self.assertEqual(got["frame"], [30, 5])
        self.assertEqual((got["frame net"], got["frame bridge encode"], got["frame body"]), ([11], [8], [20]))
        self.assertEqual(got["model instinct-decider first byte"], [690])
        self.assertEqual((got["input hold"], got["input bridge serve"], got["input wait for tick"]), ([41], [0.3], [33]))
        main = timings.main_spans(self.dir)
        self.assertEqual(sorted(main), ["frame", "input wait for tick", "model instinct-decider"])
        self.assertEqual(main["frame"], {"n": 2, "p50": 17.5, "p95": 28.8, "max": 30})

    def test_an_empty_run_directory_has_no_spans(self):
        self.assertEqual(timings.main_spans(self.dir), {})


class TimingSection(unittest.TestCase):
    def test_each_arm_gets_the_median_of_its_runs(self):
        def row(arm, p50):
            return {"status": "ok", "arm": arm, "result": {"timings": {"frame": {"n": 9, "p50": p50, "p95": p50 * 2, "max": p50 * 3}}}}

        text = report.timing_section([row("a", 10), row("a", 30), row("b", 50), {"status": "ok", "arm": "b", "result": {}}], ["a", "b"])
        self.assertIn("| a | frame | 2 | 20 | 40 | 90 |", text)
        self.assertIn("| b | frame | 1 | 50 | 100 | 150 |", text)
        self.assertEqual(report.timing_section([], ["a"]), "No run has timings.")


if __name__ == "__main__":
    unittest.main()
