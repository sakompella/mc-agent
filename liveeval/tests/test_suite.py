import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from liveeval import sheet, suite
from liveeval.scene import FAMILIES, Scene
from liveeval.tests.fake_server import answer_world_copy


class SuiteFile(unittest.TestCase):
    def test_v1_has_twenty_layouts_over_every_family_it_was_made_with_and_still_builds_them(self):
        v1 = suite.load("v1")
        self.assertEqual(len(v1.layouts), 20)
        self.assertEqual({layout.family for layout in v1.layouts}, set(FAMILIES) - {"doorway", "step_beside", "cliff_ledge", "early_game"})
        self.assertEqual(len({layout.id for layout in v1.layouts}), 20)

    def test_doorways_keeps_the_at_target_layout_and_three_more_fixed_layouts(self):
        doorways = suite.load("doorways")
        self.assertEqual(len(doorways.layouts), 4)
        self.assertEqual({layout.family for layout in doorways.layouts}, {"doorway"})
        self.assertEqual({layout.seed for layout in doorways.layouts}, {0, 1, 2, 4})
        original = next(layout for layout in suite.load("claim-reach").layouts if layout.family == "doorway")
        self.assertIn(original, doorways.layouts)

    def test_early_game_holds_both_tasks_on_one_scene_and_still_builds_it(self):
        early = suite.load("early-game")
        self.assertEqual([layout.id for layout in early.layouts], ["early_game-3-table", "early_game-3-pickaxe"])
        self.assertEqual({layout.digest for layout in early.layouts}, {Scene.from_seed("early_game", 3).digest})

    def test_loading_a_suite_does_not_pull_in_the_runner_or_the_rcon_client(self):
        code = "import sys, liveeval.suite; print(sorted({'liveeval.early_game', 'liveeval.run', 'liveeval.chat', 'rcon'} & set(sys.modules)))"
        loaded = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True, cwd=Path(__file__).resolve().parents[2])
        self.assertEqual(loaded.stdout.strip(), "[]")

    def test_a_task_goes_with_a_family_that_has_no_gold_and_only_with_one_of_them(self):
        for picks in ([("early_game", 3)], [("gold", 0, "table")], [("early_game", 3, "axe")]):
            with tempfile.TemporaryDirectory() as d:
                path = Path(d) / "t.json"
                path.write_text(suite.build("t", picks).dump())
                with self.assertRaisesRegex(ValueError, "needs a task"):
                    suite.load(str(path))

    def test_tasks_survive_dump_and_load(self):
        built = suite.build("t", [("gold", 0), ("early_game", 5, "pickaxe")])
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "t.json"
            path.write_text(built.dump())
            self.assertEqual(suite.load(str(path)), built)

    def test_the_ascii_sheet_draws_trees_and_the_outcrop(self):
        with mock.patch("sys.stdout", new_callable=io.StringIO) as out:
            sheet.main(["--suite", "early-game", "--only", "early_game-3-table", "--ascii"])
        text = out.getvalue()
        self.assertTrue(text.startswith("early_game-3-table  yaw 90"))
        self.assertTrue(all(char in text for char in "STO,"))

    def test_the_old_scenarios_are_in_the_suite_as_seed_zero(self):
        seeds = {layout.id for layout in suite.load("v1").layouts}
        self.assertLessEqual({"gold-0", "lava-0", "search-0"}, seeds)

    def test_a_changed_scene_is_refused(self):
        layout = suite.Layout("lava", 1, "000000000000")
        with self.assertRaises(suite.SuiteDrift):
            layout.scene()

    def test_dump_and_load_round_trip(self):
        built = suite.build("t", [("gold", 0), ("wall", 2)])
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "t.json"
            path.write_text(built.dump())
            self.assertEqual(suite.load(str(path)), built)
            self.assertEqual(json.loads(path.read_text())["name"], "t")

    def test_a_layout_listed_twice_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "dup.json"
            path.write_text(suite.build("dup", [("gold", 0), ("gold", 0)]).dump())
            with self.assertRaises(ValueError):
                suite.load(str(path))


class Rcon:
    def __init__(self):
        self.sent = []

    def command(self, text):
        self.sent.append(text)
        return answer_world_copy(text)


class Capture(unittest.TestCase):
    SCENES = [("a", Scene.from_seed("gold", 0)), ("b", Scene.from_seed("cliff", 1))]

    def run_capture(self, rcon, grab):
        with (
            tempfile.TemporaryDirectory() as d,
            mock.patch.object(sheet.run, "CHANGES", Path(d) / "changes.json"),
            mock.patch.object(sheet.run, "RESPAWN_RECORD", Path(d) / "respawn.json"),
        ):
            try:
                return rcon, sheet.capture(self.SCENES, rcon, grab, settle=0)
            except RuntimeError:
                return rcon, None

    def test_each_scene_is_built_before_its_frame_is_taken_and_the_arena_comes_back(self):
        seen, rcon = [], Rcon()
        frames = self.run_capture(rcon, lambda: (seen.append(len(rcon.sent)) or b"png", 10))[1]
        self.assertEqual([name for name, _ in frames], ["a", "b"])
        for (_, scene), at in zip(self.SCENES, seen):
            last_tp = next(c for c in reversed(rcon.sent[:at]) if c.startswith("tp"))
            pose = scene.start
            self.assertEqual(last_tp, f"tp {sheet.run.PLAYER} {pose.x:g} {pose.y} {pose.z:g} {pose.yaw} {pose.pitch}")
            self.assertTrue(any(c.startswith("fill") for c in rcon.sent[:at]))
        self.assertTrue(rcon.sent[-1].startswith("forceload remove"), "the box is restored last")
        self.assertTrue(any("gold_block" in c for c in rcon.sent))

    def test_the_arena_comes_back_when_the_frame_is_stale(self):
        with mock.patch.object(sheet.time, "sleep"):
            rcon = Rcon()
            frames = self.run_capture(rcon, lambda: (b"png", 99999))[1]
        self.assertIsNone(frames)
        self.assertTrue(rcon.sent[-1].startswith("forceload remove"))


class Guard(unittest.TestCase):
    def test_no_frames_are_taken_while_lamo_is_off_the_server(self):
        # a dropped client keeps serving fresh frames of the title screen
        with mock.patch.object(sheet.compare, "probe_server", return_value="lamo is not on the server"), mock.patch.object(sheet, "Rcon", side_effect=AssertionError("connected")):
            with self.assertRaises(SystemExit) as stopped:
                sheet.main(["--suite", "v1", "--only", "gold-0"])
        self.assertIn("lamo is not on the server", str(stopped.exception))


if __name__ == "__main__":
    unittest.main()
