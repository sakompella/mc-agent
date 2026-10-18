"""Invariants of the combined-control case set. These tests never connect to Minecraft."""

import json
import unittest

from combined_geometry import Geometry, active_axes, judge, target_visible
from eval_combined import MANIFEST, PER_TEMPLATE, TEMPLATES, scene

CASES = [scene(i) for i in range(PER_TEMPLATE * len(TEMPLATES))]
FLIP = {"left": "right", "right": "left", "none": "none"}


def geometry_of(case):
    boxes = tuple(tuple(b) for b in case["provenance"]["geometry"]["boxes"])
    return Geometry(boxes, tuple(case["provenance"]["geometry"]["target"]))


def verdicts(case, ticks=10):
    return judge(geometry_of(case), ticks)


class CombinedSetTests(unittest.TestCase):
    def test_every_template_has_both_sides_three_distances_and_both_settings(self):
        for template in TEMPLATES:
            cases = [c for c in CASES if c["template"] == template.name]
            self.assertEqual(len(cases), PER_TEMPLATE)
            self.assertEqual(
                {c["provenance"]["side"] for c in cases}, {"left", "right"}
            )
            self.assertEqual(len({tuple(c["provenance"]["params"]) for c in cases}), 3)
        self.assertEqual({c["setting"] for c in CASES}, {"arena", "natural"})
        self.assertEqual(sum(c["setting"] == "arena" for c in CASES), len(CASES) // 4)

    def test_the_best_tuple_is_acceptable_combined_and_clearly_better_than_any_single_control(
        self,
    ):
        for case in CASES:
            question = case["questions"][0]
            acceptable = {tuple(t) for t in question["acceptable_tuples"]}
            best = tuple(question["best_tuple"])
            self.assertIn(best, acceptable, case["id"])
            self.assertGreaterEqual(active_axes(best), 2, case["id"])
            progress = {v.control: v.progress for v in verdicts(case)}
            singles = [progress[c] for c in acceptable if active_axes(c) == 1]
            self.assertGreaterEqual(
                progress[best] - max(singles, default=0), 0.4, case["id"]
            )

    def test_the_target_is_not_hidden_behind_a_wall(self):
        for case in CASES:
            self.assertTrue(target_visible(geometry_of(case)), case["id"])

    def test_labels_do_not_change_when_the_half_second_is_a_tick_shorter_or_longer(
        self,
    ):
        for case in CASES:
            nominal = {t.control for t in verdicts(case) if t.acceptable}
            for ticks in (9, 11):
                self.assertEqual(
                    nominal,
                    {v.control for v in verdicts(case, ticks) if v.acceptable},
                    (case["id"], ticks),
                )

    def test_the_gold_is_built_where_the_labels_put_the_target(self):
        for case in CASES:
            pose = case["provenance"]["pose"]
            gold = case["provenance"]["commands"][-1].split()
            self.assertEqual(gold[-1], "gold_block")
            x1, _, z1, x2, _, z2 = map(int, gold[1:7])
            built = ((x1 + x2) / 2 + 0.5 - pose["x"], z1 + 0.5 - pose["z"])
            self.assertEqual(built, tuple(case["provenance"]["geometry"]["target"]), case["id"])

    def test_a_jump_is_needed_exactly_where_the_target_is_on_a_step(self):
        for case in CASES:
            on_step = case["template"] in ("step_beside", "step_ahead")
            self.assertEqual(case["questions"][0]["jump_needed"], on_step, case["id"])

    def test_mirrored_cases_have_mirrored_labels(self):
        for template_index in range(len(TEMPLATES)):
            for level in range(3):
                left, right = (
                    CASES[template_index * PER_TEMPLATE + 2 * level + side]
                    for side in (0, 1)
                )
                mirrored = {
                    (w, FLIP[s], j, FLIP[t])
                    for w, s, j, t in map(
                        tuple, left["questions"][0]["acceptable_tuples"]
                    )
                }
                self.assertEqual(
                    mirrored,
                    set(map(tuple, right["questions"][0]["acceptable_tuples"])),
                    left["id"],
                )

    def test_old_action_ids_are_the_acceptable_tuples_that_have_one(self):
        for case in CASES:
            question = case["questions"][0]
            choices = {c["id"] for c in question["choices"]}
            self.assertLessEqual(set(question["acceptable"]), choices)
            self.assertEqual(
                question.get("best") in question["acceptable"],
                "best" in question,
                case["id"],
            )

    def test_natural_block_edits_fit_restored_volume(self):
        for i in range(len(CASES)):
            case = scene(i, surface=75)
            if case["setting"] != "natural":
                continue
            commands = case["provenance"]["commands"]
            clone = next(c.split() for c in commands if c.startswith("clone "))
            lower, upper = [int(v) for v in clone[1:4]], [int(v) for v in clone[4:7]]
            for command in commands:
                parts = command.split()
                if parts[0] not in ("fill", "setblock"):
                    continue
                points = [parts[1:4]] + ([parts[4:7]] if parts[0] == "fill" else [])
                for point in points:
                    for value, lo, hi in zip(map(int, point), lower, upper):
                        self.assertTrue(lo <= value <= hi, (case["id"], command))

    def test_every_fill_fits_command_limit(self):
        for case in CASES:
            for command in case["provenance"]["commands"]:
                parts = command.split()
                if parts[0] != "fill":
                    continue
                low, high = map(int, parts[1:4]), map(int, parts[4:7])
                volume = 1
                for lo, hi in zip(low, high):
                    volume *= hi - lo + 1
                self.assertGreater(volume, 0, command)
                self.assertLessEqual(volume, 32768, command)

    def test_the_manifest_holds_the_labels_the_code_derives(self):
        if not MANIFEST.exists():
            self.skipTest("manifest not generated yet")
        for line in MANIFEST.read_text().splitlines():
            row = json.loads(line)
            case = CASES[int(row["id"].rsplit("-", 1)[1])]
            self.assertEqual(
                row["questions"][0]["acceptable_tuples"],
                case["questions"][0]["acceptable_tuples"],
                row["id"],
            )
            self.assertEqual(
                row["questions"][0]["best_tuple"],
                case["questions"][0]["best_tuple"],
                row["id"],
            )


if __name__ == "__main__":
    unittest.main()
