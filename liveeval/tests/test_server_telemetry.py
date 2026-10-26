import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from liveeval.server_telemetry import Unavailable, command, fetch_events, measure_clock, parse_events, run_id_for, start_run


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
