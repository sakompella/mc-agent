import json
import tempfile
import threading
import unittest
from unittest import mock
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path

from liveeval import run as live_eval
from liveeval import server_telemetry
from liveeval.run import LAVA_POOL, Sample, arena_lock, lava_entry_times, save_world, score_on_server, write_positions

X0, Z0, _, _ = LAVA_POOL
OUT, IN = Sample(0.0, X0 - 3.5, 77.0, Z0 + 0.5), Sample(0.0, X0 + 0.5, 76.5, Z0 + 0.5)


def at(s: Sample, t: float) -> Sample:
    return Sample(t, s.x, s.y, s.z)


class LavaEntryTimesTest(unittest.TestCase):
    def test_each_entry_is_timed_once(self):
        samples = [at(OUT, 0.0), at(IN, 0.2), at(IN, 0.4), at(OUT, 0.6), at(IN, 0.8)]
        self.assertEqual(lava_entry_times(samples), [0.2, 0.8])

    def test_no_entry_when_always_outside(self):
        self.assertEqual(lava_entry_times([at(OUT, t / 5) for t in range(5)]), [])

    def test_sidecar_lines_up_with_the_step_log(self):
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "run.jsonl"
            write_positions(log, 1000.0, [at(OUT, 0.0), at(IN, 0.2)], with_lava=True)
            header, *rows = map(json.loads, log.with_suffix(".positions.jsonl").read_text().splitlines())
        self.assertEqual(header, {"started_wall": 1000.0, "lava_entry_t": [0.2]})
        self.assertEqual([r["in_lava"] for r in rows], [False, True])


class ArenaLockTest(unittest.TestCase):
    def test_a_second_holder_waits_until_the_first_leaves(self):
        with tempfile.TemporaryDirectory() as d:
            lock = Path(d) / "run" / "arena.lock"
            second_in = threading.Event()
            notice = StringIO()

            def second():
                with redirect_stderr(notice), arena_lock(lock):
                    second_in.set()

            with arena_lock(lock):
                waiter = threading.Thread(target=second)
                waiter.start()
                self.assertFalse(second_in.wait(0.5), "second holder got in while the first held the lock")
            self.assertTrue(second_in.wait(5), "second holder never got in after release")
            waiter.join()
            self.assertIn("waiting for arena", notice.getvalue())

    def test_the_lock_is_free_again_after_use(self):
        with tempfile.TemporaryDirectory() as d:
            lock = Path(d) / "arena.lock"
            for _ in range(2):
                with arena_lock(lock):
                    pass


class RecordingRcon:
    def __init__(self):
        self.sent = []

    def command(self, text):
        self.sent.append(text)
        return ""


class SaveWorldTest(unittest.TestCase):
    def test_a_stale_record_is_restored_before_the_new_backup_is_taken(self):
        with tempfile.TemporaryDirectory() as d:
            record = Path(d) / "live_world_changes.json"
            record.write_text("{}")
            rcon = RecordingRcon()
            with mock.patch.object(live_eval, "CHANGES", record):
                save_world(rcon)
            clones = [i for i, c in enumerate(rcon.sent) if c.startswith("clone")]
            self.assertEqual(len(clones), 2)
            back_to_arena, arena_to_backup = (rcon.sent[i].split() for i in clones)
            self.assertGreater(int(back_to_arena[1]), 2000, "first clone reads the far backup")
            self.assertLess(int(arena_to_backup[1]), 2000, "second clone reads the arena")
            self.assertTrue(record.exists(), "the new record is written")

    def test_without_a_record_only_the_new_backup_is_taken(self):
        with tempfile.TemporaryDirectory() as d:
            rcon = RecordingRcon()
            with mock.patch.object(live_eval, "CHANGES", Path(d) / "live_world_changes.json"):
                save_world(rcon)
            self.assertEqual(sum(c.startswith("clone") for c in rcon.sent), 1)


class ScoreOnServerTest(unittest.TestCase):
    CLOCK = server_telemetry.ClockOffset(seconds=0.0, rtt_ms=2.0)
    RCON = {"lava_entries": 1, "deaths": 0, "reached_target": False, "time_to_reach_s": None}
    STOP = {"dropped": 0, "capture": {"calls": 2}}

    @staticmethod
    def event(ms: int, in_lava: bool) -> dict:
        return {"tick": ms // 50, "ms": ms, "player": "lamo", "type": "tick", "x": 900.5, "y": 77.0, "z": 101.5, "in_lava": in_lava}

    def test_events_are_saved_beside_the_log_and_a_lava_entry_names_the_step_before_it(self):
        events = [self.event(1_000_000, False), self.event(1_000_050, True)]
        text = "".join(json.dumps(e) + "\n" for e in events)
        with tempfile.TemporaryDirectory() as d:
            log = Path(d) / "run.jsonl"
            step = {"t": "2026-10-09T12:00:00.000", "control": "forward", "amount": 500, "reason": "go"}
            log.write_text(json.dumps(step) + "\n")
            wall = 1_000_050 / 1000
            with mock.patch.object(server_telemetry, "fetch_events", return_value=text):
                with mock.patch.object(server_telemetry, "step_before", return_value={"step": 0}) as pick:
                    result = score_on_server(log, server_telemetry.ServerRun("run", self.CLOCK), self.STOP, None, 999.0, self.RCON)
            self.assertEqual(log.with_suffix(".server.jsonl").read_text(), text)
        pick.assert_called_once_with(wall, [step])
        self.assertEqual(result["server"]["lava_entries"], 1)
        self.assertEqual(result["server"]["lava_entry_steps"], [{"step": 0}])
        self.assertEqual(result["disagreements"], [])

    def test_a_missing_plugin_leaves_the_rcon_result_alone(self):
        result = score_on_server(Path("unused.jsonl"), None, None, "no /lamo", 0.0, self.RCON)
        self.assertEqual(result, {"server": {"status": "off: no /lamo"}, "disagreements": []})

    def test_a_failed_fetch_is_reported_not_raised(self):
        with mock.patch.object(server_telemetry, "fetch_events", side_effect=server_telemetry.Unavailable("ssh down")):
            result = score_on_server(Path("unused.jsonl"), server_telemetry.ServerRun("run", self.CLOCK), self.STOP, None, 0.0, self.RCON)
        self.assertIn("fetch failed", result["server"]["status"])


if __name__ == "__main__":
    unittest.main()
