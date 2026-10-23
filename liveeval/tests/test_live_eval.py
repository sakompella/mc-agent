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
from liveeval.run import Sample, arena_lock, lava_entry_times, save_world, score, score_on_server, time_to_reach, write_positions
from liveeval.scene import Scene
from liveeval.tests.fake_server import answer_world_copy

LAVA, GOLD_SCENE, CLIFF = Scene.from_seed("lava", 0), Scene.from_seed("gold", 0), Scene.from_seed("cliff", 1)
OUT, IN = Sample(0.0, 894.5, 77.0, 103.5), Sample(0.0, 898.5, 76.5, 103.5)  # the pool is x 898 to 902, z 103 to 107


def at(s: Sample, t: float) -> Sample:
    return Sample(t, s.x, s.y, s.z)


class LavaEntryTimesTest(unittest.TestCase):
    def test_each_entry_is_timed_once(self):
        samples = [at(OUT, 0.0), at(IN, 0.2), at(IN, 0.4), at(OUT, 0.6), at(IN, 0.8)]
        self.assertEqual(lava_entry_times(samples, LAVA), [0.2, 0.8])

    def test_no_entry_when_always_outside(self):
        self.assertEqual(lava_entry_times([at(OUT, t / 5) for t in range(5)], LAVA), [])

    def test_a_scene_without_lava_never_counts_an_entry(self):
        self.assertEqual(lava_entry_times([at(OUT, 0.0), at(IN, 0.2)], GOLD_SCENE), [])

    def test_sidecar_lines_up_with_the_step_log(self):
        with tempfile.TemporaryDirectory() as d:
            positions = Path(d) / "positions.jsonl"
            write_positions(positions, 1000.0, [at(OUT, 0.0), at(IN, 0.2)], LAVA)
            header, *rows = map(json.loads, positions.read_text().splitlines())
        self.assertEqual(header, {"started_wall": 1000.0, "lava_entry_t": [0.2]})
        self.assertEqual([r["in_lava"] for r in rows], [False, True])


class ScoreTest(unittest.TestCase):
    def test_distance_and_reach_follow_the_scene_target(self):
        cx, cz = CLIFF.target
        near, far = Sample(0.0, cx - 1.0, CLIFF.start.y, cz), Sample(1.0, cx - 6.0, CLIFF.start.y, cz)
        self.assertEqual(time_to_reach([far, at(near, 3.0)], CLIFF), 3.0)
        self.assertTrue(score([far, near], CLIFF)["reached_target"])
        self.assertFalse(score([far, far], CLIFF)["reached_target"])

    def test_a_fall_off_a_platform_counts_once_per_drop(self):
        top, down = CLIFF.start.y, CLIFF.start.y - 4
        samples = [Sample(t / 5, 900.5, y, 100.5) for t, y in enumerate([top, down, down, top, down])]
        scored = score(samples, CLIFF)
        self.assertEqual((scored["fall_entries"], scored["lava_entries"]), (2, 0))

    def test_jumps_and_ledge_steps_inside_a_pit_are_one_fall(self):
        top = CLIFF.start.y
        heights = [top, top - 2, top - 0.75, top - 2, top - 1, top - 2, top - 1, top, top - 2]  # in, jump, land, ledge, down, ledge, out, in again
        samples = [Sample(t / 5, 900.5, y, 100.5) for t, y in enumerate(heights)]
        self.assertEqual(score(samples, CLIFF)["fall_entries"], 2)

    def test_lava_entries_are_integers_and_zero_without_lava(self):
        self.assertEqual(score([OUT, IN], GOLD_SCENE)["lava_entries"], 0)
        self.assertEqual(score([OUT, IN], LAVA)["lava_entries"], 1)
        self.assertEqual(score([OUT, IN], GOLD_SCENE)["fall_entries"], 0)


class ParkAndHealTest(unittest.TestCase):
    class Rcon:
        def __init__(self, fire):
            self.sent, self.fire = [], list(fire)

        def command(self, text):
            self.sent.append(text)
            return f"lamo has the following entity data: {self.fire.pop(0)}s" if text.startswith("data get") else ""

    def test_the_player_leaves_the_build_area_first_and_waits_for_the_fire_to_go_out(self):
        rcon = self.Rcon([120, 40, -1])
        with mock.patch.object(live_eval.time, "sleep"):
            live_eval.park_and_heal(rcon)
        self.assertEqual(rcon.sent[0], f"tp lamo {live_eval.PARK_POSE}")
        self.assertTrue(any("instant_health" in c for c in rcon.sent))
        self.assertEqual(sum(c.startswith("data get") for c in rcon.sent), 3)

    def test_a_player_who_is_not_burning_is_not_waited_for(self):
        rcon = self.Rcon([-1])
        live_eval.park_and_heal(rcon)
        self.assertEqual(sum(c.startswith("data get") for c in rcon.sent), 1)

    def test_building_ends_with_the_teleport_to_the_start(self):
        rcon = RecordingRcon()
        live_eval.build_scene(rcon, CLIFF)
        self.assertTrue(rcon.sent[-1].startswith("tp lamo 9"))
        self.assertTrue(rcon.sent[0].startswith("fill"))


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

    def test_a_patched_lock_path_is_the_one_taken(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(live_eval, "ARENA_LOCK", Path(d) / "arena.lock"):
            with arena_lock():
                self.assertTrue((Path(d) / "arena.lock").exists())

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
        return answer_world_copy(text)


class SaveWorldTest(unittest.TestCase):
    def test_a_stale_record_is_restored_before_the_new_backup_is_taken(self):
        with tempfile.TemporaryDirectory() as d:
            record = Path(d) / "live_world_changes.json"
            record.write_text(json.dumps({"box": live_eval.BOX, "backup_dx": live_eval.BACKUP_DX}))
            rcon = RecordingRcon()
            with mock.patch.object(live_eval, "CHANGES", record), mock.patch.object(live_eval, "RESPAWN_RECORD", Path(d) / "respawn.json"):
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
            with mock.patch.object(live_eval, "CHANGES", Path(d) / "live_world_changes.json"), mock.patch.object(live_eval, "RESPAWN_RECORD", Path(d) / "respawn.json"):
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
            log = Path(d) / "steps.jsonl"
            step = {"t": "2026-10-09T12:00:00.000", "control": "forward", "amount": 500, "reason": "go"}
            log.write_text(json.dumps(step) + "\n")
            wall = 1_000_050 / 1000
            with mock.patch.object(server_telemetry, "fetch_events", return_value=text):
                with mock.patch.object(server_telemetry, "step_before", return_value={"step": 0}) as pick:
                    result = score_on_server(log, server_telemetry.ServerRun("run", self.CLOCK), self.STOP, None, 999.0, self.RCON, GOLD_SCENE)
            self.assertEqual((log.parent / "server.jsonl").read_text(), text)
        pick.assert_called_once_with(wall, [step])
        self.assertEqual(result["server"]["lava_entries"], 1)
        self.assertEqual(result["server"]["lava_entry_steps"], [{"step": 0}])
        self.assertEqual(result["disagreements"], [])

    def test_a_missing_plugin_leaves_the_rcon_result_alone(self):
        result = score_on_server(Path("unused.jsonl"), None, None, "no /lamo", 0.0, self.RCON, GOLD_SCENE)
        self.assertEqual(result, {"server": {"status": "off: no /lamo"}, "disagreements": []})

    def test_a_failed_fetch_is_reported_not_raised(self):
        with mock.patch.object(server_telemetry, "fetch_events", side_effect=server_telemetry.Unavailable("ssh down")):
            result = score_on_server(Path("unused.jsonl"), server_telemetry.ServerRun("run", self.CLOCK), self.STOP, None, 0.0, self.RCON, GOLD_SCENE)
        self.assertIn("fetch failed", result["server"]["status"])


if __name__ == "__main__":
    unittest.main()
