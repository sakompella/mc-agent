"""A set's settings, player, arena lock and records as liveeval reads them, and that runs on two sets stay apart. No game, no network."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from liveeval import run
from liveeval.scene import Scene

ROOT = Path(__file__).resolve().parents[2]
IMPORT_RUN = """
import json, sys
from pathlib import Path
sys.path.insert(0, "tools")
import site_env
site_env.SETS_DIR = Path(sys.argv[1])
from liveeval import run
print(json.dumps({"set": run.SET.name, "player": run.PLAYER, "lock": str(run.ARENA_LOCK), "changes": str(run.CHANGES),
                  "respawn": str(run.RESPAWN_RECORD), "inventory": str(run.INVENTORY_RECORD)}))
"""


def imported(sets_dir: Path, lamo_set: str | None) -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith("MC_") and k != "LAMO_SET"}
    if lamo_set is not None:
        env["LAMO_SET"] = lamo_set
    done = subprocess.run([sys.executable, "-c", IMPORT_RUN, str(sets_dir)], cwd=ROOT, env=env, capture_output=True, text=True)
    if done.returncode:
        raise AssertionError(done.stderr)
    return json.loads(done.stdout)


class SetImportTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.sets = Path(directory.name)
        (self.sets / "lamo_b.env").write_text('MC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_TOKEN_FILE="/t/b token"\n')

    def test_without_a_set_the_player_lock_and_records_are_where_they_were(self):
        seen = imported(self.sets, None)
        self.assertEqual(seen["set"], "lamo")
        self.assertEqual(seen["player"], (ROOT / "client" / "player_name.txt").read_text().strip())
        self.assertEqual(seen["lock"], str(ROOT / "run" / "arena.lock"))
        self.assertEqual(seen["inventory"], str(ROOT / "run" / "inventory-check.json"))
        self.assertEqual(seen["changes"], str(ROOT / "logs" / "agent" / "live_world_changes.json"))
        self.assertEqual(seen["respawn"], str(ROOT / "logs" / "agent" / "live_respawn.json"))

    def test_a_named_set_has_its_own_player_lock_and_records(self):
        seen, default = imported(self.sets, "lamo_b"), imported(self.sets, None)
        self.assertEqual((seen["set"], seen["player"]), ("lamo_b", "lamo_b"))
        self.assertEqual(seen["lock"], str(ROOT / "run" / "sets" / "lamo_b" / "arena.lock"))
        for path in ("lock", "changes", "respawn", "inventory"):
            self.assertNotEqual(seen[path], default[path], path)


DEFAULT = run.site_env.Set("lamo", {}, "lamo", "http://127.0.0.1:8766", ROOT / "run" / "bridge-token")


def lamo_b(token_file: Path) -> run.site_env.Set:
    return run.site_env.Set("lamo_b", {}, "lamo_b", "http://127.0.0.1:8767", token_file)


class SetRunIdTests(unittest.TestCase):
    def test_runs_on_two_sets_in_the_same_second_get_two_directories(self):
        scene = Scene.from_seed("early_game", 0)
        with mock.patch.object(run.time, "strftime", return_value="20261023-120000"):
            with mock.patch.object(run, "SET", lamo_b(Path("/t/b.token"))):
                named = run.make_run_id(scene, "x")
            with mock.patch.object(run, "SET", DEFAULT):
                default = run.make_run_id(scene, "x")
        self.assertEqual(default, "20261023-120000-early_game-0-x")
        self.assertNotEqual(named, default)


class SetFlagTests(unittest.TestCase):
    def test_python_m_liveeval_set_reaches_the_set_reader_before_anything_connects(self):
        env = {k: v for k, v in os.environ.items() if k != "LAMO_SET"}
        done = subprocess.run([sys.executable, "-m", "liveeval", "--set", "../site", "restore"], cwd=ROOT, env=env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 1)
        self.assertIn("LAMO_SET must be", done.stderr)


if __name__ == "__main__":
    unittest.main()
