import re
import unittest
from dataclasses import replace

from liveeval import scene as S
from liveeval.scene import Block, Pose, Rect, Scene

SEEDS = range(0, 31)


def with_blocks(scene: Scene, *extra: Block) -> Scene:
    return replace(scene, blocks=(*scene.blocks, *extra))


class Determinism(unittest.TestCase):
    def test_a_seed_always_gives_the_same_scene(self):
        for family in S.FAMILIES:
            for seed in (1, 7, 30):
                self.assertEqual(Scene.from_seed(family, seed), Scene.from_seed(family, seed))

    def test_seeds_give_different_layouts(self):
        for family in S.FAMILIES:
            digests = {Scene.from_seed(family, seed).digest for seed in range(1, 11)}
            self.assertGreaterEqual(len(digests), 8, family)

    def test_a_scene_survives_a_round_trip_through_json_data(self):
        for family in S.FAMILIES:
            scene = Scene.from_seed(family, 3)
            self.assertEqual(Scene.from_dict(scene.to_dict()), scene)

    def test_an_unknown_family_is_refused(self):
        with self.assertRaises(ValueError):
            Scene.from_seed("swamp", 1)


class Legacy(unittest.TestCase):
    FLOOR = ["fill 880 76 90 920 76 140 stone", "fill 880 77 90 920 84 140 air"]
    GOLD = ["fill 905 77 109 906 77 110 gold_block"]
    LAVA = ["fill 898 76 103 902 76 107 lava"]

    def test_seed_zero_of_the_old_scenarios_builds_the_same_blocks(self):
        self.assertEqual(Scene.from_seed("gold", 0).commands(), self.FLOOR + self.GOLD)
        self.assertEqual(Scene.from_seed("lava", 0).commands(), self.FLOOR + self.GOLD + self.LAVA)
        self.assertEqual(Scene.from_seed("search", 0).commands(), self.FLOOR + self.GOLD)

    def test_the_old_start_poses_are_kept(self):
        self.assertEqual(Scene.from_seed("lava", 0).start, Pose(900.5, 77, 101.5, 0, 5))
        self.assertEqual(Scene.from_seed("search", 0).start.yaw, 90)
        self.assertEqual(Scene.from_seed("gold", 0).target, (906.0, 110.0))


class EveryGeneratedScene(unittest.TestCase):
    def scenes(self):
        return [(family, seed, Scene.from_seed(family, seed)) for family in S.FAMILIES for seed in SEEDS]

    def test_validates_clean(self):
        for family, seed, scene in self.scenes():
            self.assertEqual(S.problems(scene), [], f"{family} {seed}")

    def test_fits_the_arena_box_and_so_its_save_and_restore(self):
        bx0, by0, bz0, bx1, by1, bz1 = S.ARENA_BOX
        for family, seed, scene in self.scenes():
            for command in scene.commands():
                x0, y0, z0, x1, y1, z1 = map(int, re.match(r"fill (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) ", command).groups())
                self.assertTrue(bx0 <= x0 <= x1 <= bx1 and by0 <= y0 <= y1 <= by1 and bz0 <= z0 <= z1 <= bz1, f"{family} {seed}: {command}")
            self.assertTrue(bx0 < scene.start.x < bx1 and bz0 < scene.start.z < bz1)

    def test_the_gold_can_be_reached_without_touching_a_hazard(self):
        for family, seed, scene in self.scenes():
            self.assertIsNotNone(scene.path_length(), f"{family} {seed}")

    def test_the_start_is_clear_of_lava_and_drops(self):
        for family, seed, scene in self.scenes():
            self.assertGreaterEqual(scene.grid.distance_to_hazard(scene.start.x, scene.start.z), S.START_HAZARD_CLEARANCE, f"{family} {seed}")

    def test_nothing_is_built_on_the_parking_cell(self):
        for family, seed, scene in self.scenes():
            self.assertFalse(any(b.rect.contains(*S.PARK_CELL) for b in scene.blocks), f"{family} {seed}")

    def test_a_platform_scene_starts_on_the_platform(self):
        for seed in SEEDS:
            scene = Scene.from_seed("cliff", seed)
            self.assertEqual(scene.start.y, S.FLOOR_Y + 1 + S.PLATFORM_HEIGHT)
            self.assertTrue(scene.platform.rect.contains(*scene.start.cell))


class FamilyShapes(unittest.TestCase):
    def test_lava_sits_on_the_straight_line_and_lava_side_does_not(self):
        for seed in SEEDS:
            self.assertEqual(Scene.from_seed("lava", seed).line_clearance(), 0)
            self.assertGreaterEqual(Scene.from_seed("lava_side", seed).line_clearance(), 1.0)

    def test_search_and_wall_hide_the_gold_and_the_others_show_it(self):
        for seed in SEEDS:
            self.assertFalse(Scene.from_seed("search", seed).target_in_view())
            self.assertFalse(Scene.from_seed("wall", seed).target_in_view())
            for family in ("gold", "lava", "lava_side", "two_pools", "cliff"):
                self.assertTrue(Scene.from_seed(family, seed).target_in_view(), f"{family} {seed}")

    def test_two_pools_has_two_pools_and_cliff_has_a_pit_in_the_way(self):
        for seed in SEEDS:
            self.assertEqual(len(Scene.from_seed("two_pools", seed).of("lava")), 2)
            self.assertEqual(Scene.from_seed("cliff", seed).line_clearance(), 0)

    def test_a_wall_makes_the_walk_longer_than_the_open_floor(self):
        for seed in SEEDS:
            scene = Scene.from_seed("wall", seed)
            open_floor = replace(scene, blocks=tuple(b for b in scene.blocks if b.kind != "wall"))
            self.assertGreater(scene.path_length(), open_floor.path_length())

    def test_the_step_beside_gold_sits_on_the_step_out_of_reach_from_the_floor(self):
        for seed in SEEDS:
            scene = Scene.from_seed("step_beside", seed)
            step, gold = scene.of("step")[0], scene.of("gold")[0]
            self.assertTrue(all(step.rect.contains(*cell) for cell in gold.rect.cells()))
            floor_cells = [(x, z) for x in range(step.rect.x0 - 1, step.rect.x1 + 2) for z in range(step.rect.z0 - 1, step.rect.z1 + 2) if not step.rect.contains(x, z)]
            self.assertGreater(min(Rect(x, z, x, z).distance_to(*scene.target) for x, z in floor_cells), 2.5, seed)
            gold_fill = next(c for c in scene.commands() if c.endswith("gold_block"))
            self.assertEqual(int(gold_fill.split()[2]), S.FLOOR_Y + 1 + step.height)

    def test_the_four_yaws_all_turn_up(self):
        self.assertEqual({Scene.from_seed("gold", seed).start.yaw for seed in SEEDS}, {0, 90, 180, 270})


class Rotation(unittest.TestCase):
    def test_ahead_and_left_follow_the_yaw(self):
        gold = S.LocalBlock("gold", 5, 6, 3, 4)
        start = (900, 110)
        # yaw 0 faces +z with +x on the left, yaw 90 faces -x with +z on the left
        self.assertEqual(S._world_rect(gold, 0, start), Rect(903, 115, 904, 116))
        self.assertEqual(S._world_rect(gold, 90, start), Rect(894, 113, 895, 114))
        self.assertEqual(S._world_rect(gold, 180, start), Rect(896, 104, 897, 105))
        self.assertEqual(S._world_rect(gold, 270, start), Rect(905, 106, 906, 107))


class Validation(unittest.TestCase):
    def test_a_ring_of_lava_round_the_gold_is_caught_as_unreachable(self):
        scene = Scene.from_seed("gold", 0)
        ring = [Rect(902, 106, 909, 107), Rect(902, 112, 909, 113), Rect(902, 108, 903, 111), Rect(908, 108, 909, 111)]
        problems = S.problems(with_blocks(replace(scene, family="lava"), *(Block("lava", r) for r in ring)))
        self.assertIn("the gold cannot be reached without touching a hazard", problems)

    def test_a_wall_that_closes_the_gold_in_is_caught(self):
        scene = Scene.from_seed("gold", 0)
        ring = [Rect(902, 106, 909, 107), Rect(902, 112, 909, 113), Rect(902, 108, 903, 111), Rect(908, 108, 909, 111)]
        self.assertIn("the gold cannot be reached without touching a hazard", S.problems(with_blocks(scene, *(Block("wall", r, 2) for r in ring))))

    def test_a_pool_right_next_to_the_start_is_caught(self):
        scene = replace(Scene.from_seed("lava", 0), blocks=(Block("gold", Rect(905, 109, 906, 110)), Block("lava", Rect(900, 102, 902, 104))))
        self.assertTrue(any("closer than" in p for p in S.problems(scene)))

    def test_a_start_on_lava_is_caught(self):
        scene = replace(Scene.from_seed("lava", 0), blocks=(Block("gold", Rect(905, 109, 906, 110)), Block("lava", Rect(899, 100, 901, 102))))
        self.assertIn("the start is on a hazard or a block", S.problems(scene))

    def test_a_block_outside_the_box_is_caught(self):
        scene = with_blocks(Scene.from_seed("lava", 0), Block("lava", Rect(915, 135, 925, 138)))
        self.assertTrue(any("outside the arena box" in p for p in S.problems(scene)))

    def test_a_pool_where_the_gold_is_caught(self):
        scene = with_blocks(Scene.from_seed("lava", 0), Block("lava", Rect(906, 110, 907, 111)))
        self.assertIn("wall, lava and gold overlap", S.problems(scene))

    def test_a_family_that_misses_its_shape_is_caught(self):
        self.assertTrue(S.problems(replace(Scene.from_seed("lava", 0), family="lava_side")))
        self.assertTrue(S.problems(replace(Scene.from_seed("gold", 0), family="search")))


if __name__ == "__main__":
    unittest.main()
