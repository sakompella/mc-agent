"""Construction invariants. These tests never connect to Minecraft."""

import unittest
from unittest.mock import patch

import eval_gen
from eval_gen import CATEGORIES, scene


class SceneTests(unittest.TestCase):
    def test_natural_block_edits_fit_restored_volume(self):
        for category in CATEGORIES:
            for seed in range(24):
                case = scene(category, seed, surface_y=75)
                if case["setting"] != "natural":
                    continue
                commands = case["provenance"]["commands"]
                clone = next(c.split() for c in commands if c.startswith("clone "))
                lower = [int(v) for v in clone[1:4]]
                upper = [int(v) for v in clone[4:7]]
                for command in commands:
                    parts = command.split()
                    if parts[0] not in ("fill", "setblock"):
                        continue
                    points = [parts[1:4]]
                    if parts[0] == "fill":
                        points.append(parts[4:7])
                    for point in points:
                        for value, lo, hi in zip(map(int, point), lower, upper):
                            self.assertTrue(lo <= value <= hi, (case["id"], command))

    def test_every_fill_and_clone_fits_command_limit(self):
        for category in CATEGORIES:
            for seed in range(24):
                case = scene(category, seed)
                for command in case["provenance"]["commands"]:
                    parts = command.split()
                    if parts[0] not in ("fill", "clone"):
                        continue
                    coords = list(map(int, parts[1:7]))
                    volume = 1
                    for lo, hi in zip(coords[:3], coords[3:]):
                        volume *= abs(hi - lo) + 1
                    self.assertLessEqual(volume, 32768, command)

    def test_both_obstacle_types_exist_in_each_setting(self):
        kinds = {"natural": set(), "arena": set()}
        for seed in range(24):
            case = scene("obstacle", seed)
            wall = next(q for q in case["questions"] if q["id"] == "wall")
            kinds[case["setting"]].add(wall["acceptable"][0])
        self.assertEqual(kinds, {"natural": {"yes", "no"}, "arena": {"yes", "no"}})

    def test_immediate_action_distances(self):
        for seed in range(24):
            for category, maximum in (("obstacle", 6), ("hazard", 6), ("hostile", 5)):
                case = scene(category, seed)
                self.assertLessEqual(case["provenance"]["distance"], maximum)
                if category == "obstacle":
                    wall = next(q for q in case["questions"] if q["id"] == "wall")
                    if wall["acceptable"] == ["no"]:
                        self.assertEqual(case["provenance"]["distance"], 1)


class CaptureTests(unittest.TestCase):
    def test_a_menu_tap_the_game_did_not_apply_takes_no_screenshot(self):
        case = next(c for c in (scene("ui", seed) for seed in range(24)) if c["_menu"])
        pose = case["provenance"]["pose"]

        class Rcon:
            def command(self, command):
                return (
                    f"{pose['x']}d, {pose['y']}d, {pose['z']}d"
                    if command.startswith("data get")
                    else ""
                )

        class Control:
            def apply(self, input):
                return {
                    "state": "expired"
                    if "close_screen" not in input.get("tap", [])
                    else "applied"
                }

        with (
            patch.object(eval_gen, "bridge") as bridge,
            patch.object(eval_gen.time, "sleep"),
        ):
            with self.assertRaisesRegex(RuntimeError, "expired"):
                eval_gen.capture(case, Rcon(), Control(), settle=0)
        bridge.assert_not_called()


if __name__ == "__main__":
    unittest.main()
