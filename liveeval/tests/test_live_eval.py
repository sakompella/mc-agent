import json
import tempfile
import threading
import unittest
from unittest import mock
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path

from liveeval import run as live_eval
from liveeval.run import arena_lock, save_world
from liveeval.scene import Scene
from liveeval.tests.fake_server import answer_world_copy

LEDGE = Scene.from_seed("cliff_ledge", 1)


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
        live_eval.build_scene(rcon, LEDGE)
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


if __name__ == "__main__":
    unittest.main()
