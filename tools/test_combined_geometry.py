"""Label derivation for the combined-control cases. These tests never connect to Minecraft."""

import unittest

from combined_geometry import (
    Geometry,
    TUPLES,
    active_axes,
    best_control,
    judge,
    simulate,
)

WALL_AHEAD = Geometry(((-8.5, 8.5, 1.5, 2.5, 3),), (0, 6))
STEP_AHEAD = Geometry(((-8.5, 8.5, 0.5, 3.5, 1),), (0, 3))
OPEN_GROUND = Geometry((), (0, 8))


def verdicts(geometry):
    return {v.control: v for v in judge(geometry)}


class SimulationTests(unittest.TestCase):
    def test_walking_into_a_wall_ends_pressed_against_it(self):
        end = simulate(WALL_AHEAD, ("forward", "none", "no-jump", "none"))
        self.assertTrue(end.pressed)
        self.assertAlmostEqual(end.f, 1.2, places=2)

    def test_a_step_stops_a_walk_and_a_jump_climbs_it(self):
        walk = simulate(STEP_AHEAD, ("forward", "none", "no-jump", "none"))
        self.assertTrue(walk.pressed)
        self.assertEqual(walk.height, 0)
        jump = simulate(STEP_AHEAD, ("forward", "none", "jump", "none"))
        self.assertFalse(jump.pressed)
        self.assertGreater(jump.f, 1.5)

    def test_strafe_and_walk_together_are_not_faster(self):
        straight = simulate(OPEN_GROUND, ("forward", "none", "no-jump", "none"))
        diagonal = simulate(OPEN_GROUND, ("forward", "left", "no-jump", "none"))
        self.assertAlmostEqual(
            (diagonal.lat**2 + diagonal.f**2) ** 0.5, straight.f, places=6
        )


class LabelTests(unittest.TestCase):
    def test_open_ground_ahead_accepts_walking_and_not_backing_up(self):
        by_control = verdicts(OPEN_GROUND)
        self.assertTrue(by_control[("forward", "none", "no-jump", "none")].acceptable)
        self.assertFalse(by_control[("back", "none", "no-jump", "none")].acceptable)
        self.assertFalse(by_control[("none", "none", "no-jump", "none")].acceptable)

    def test_a_tuple_that_ends_pressed_against_a_wall_is_rejected_whatever_its_progress(
        self,
    ):
        pressed = [v for v in judge(WALL_AHEAD) if v.pressed]
        self.assertTrue(pressed)
        self.assertFalse(any(v.acceptable for v in pressed))
        close_doorway = Geometry(
            ((-8.5, 1.5, 1.5, 2.5, 3), (4.5, 8.5, 1.5, 2.5, 3)), (3, 6)
        )
        diagonal = verdicts(close_doorway)[("forward", "left", "no-jump", "none")]
        self.assertTrue(diagonal.pressed)
        self.assertGreater(diagonal.progress, 1)
        self.assertFalse(diagonal.acceptable)

    def test_a_jump_is_part_of_the_best_only_where_it_helps(self):
        self.assertFalse(
            verdicts(STEP_AHEAD)[("forward", "none", "no-jump", "none")].acceptable
        )
        self.assertEqual(
            best_control(judge(STEP_AHEAD)).control, ("forward", "none", "jump", "none")
        )
        self.assertEqual(
            best_control(judge(OPEN_GROUND)).control,
            ("forward", "none", "no-jump", "none"),
        )

    def test_turning_toward_a_target_off_to_the_side_is_progress(self):
        geometry = Geometry((), (4, 4))
        by_control = verdicts(geometry)
        self.assertTrue(by_control[("none", "none", "no-jump", "left")].acceptable)
        self.assertFalse(by_control[("none", "none", "no-jump", "right")].acceptable)

    def test_mirroring_the_scene_mirrors_every_verdict(self):
        geometry = Geometry(
            ((-8.5, 0.5, 3.5, 4.5, 3), (2.5, 8.5, 3.5, 4.5, 3)), (1.5, 8)
        )
        flip = {"left": "right", "right": "left", "none": "none"}
        original, mirrored = verdicts(geometry), verdicts(geometry.mirrored())
        for walk, strafe, jump, turn in TUPLES:
            twin = mirrored[(walk, flip[strafe], jump, flip[turn])]
            self.assertAlmostEqual(
                original[(walk, strafe, jump, turn)].progress, twin.progress, places=6
            )
            self.assertEqual(original[(walk, strafe, jump, turn)].pressed, twin.pressed)

    def test_the_diagonal_to_a_doorway_beats_every_single_control(self):
        doorway = Geometry(((-8.5, 1.5, 3.5, 4.5, 3), (4.5, 8.5, 3.5, 4.5, 3)), (3, 8))
        best = best_control(judge(doorway))
        self.assertEqual(best.control, ("forward", "left", "no-jump", "none"))
        singles = [
            v.progress
            for v in judge(doorway)
            if v.acceptable and active_axes(v.control) == 1
        ]
        self.assertGreater(best.progress, max(singles) + 0.4)


if __name__ == "__main__":
    unittest.main()
