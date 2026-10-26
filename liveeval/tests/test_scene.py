import math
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

    def test_an_unknown_family_is_refused(self):
        with self.assertRaises(ValueError):
            Scene.from_seed("swamp", 1)


class PitDepth(unittest.TestCase):
    def test_a_pit_is_cut_as_deep_as_its_height_below_the_platform_top(self):
        platform = Block("platform", Rect(890, 100, 900, 110), S.PLATFORM_HEIGHT)
        gold = Block("gold", Rect(895, 108, 896, 109))
        pits = {depth: Scene("x", 0, "", Pose(895.5, S.FLOOR_Y + 1 + S.PLATFORM_HEIGHT, 102.5, 0), (platform, Block("pit", Rect(893, 104, 897, 105), depth), gold)) for depth in (1, 2, S.PLATFORM_HEIGHT)}
        top = S.FLOOR_Y + S.PLATFORM_HEIGHT
        for depth, scene in pits.items():
            self.assertIn(f"fill 893 {top + 1 - depth} 104 897 {top} 105 air", scene.commands(), depth)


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
            if family in S.TARGETLESS:
                continue
            self.assertIsNotNone(scene.path_length(), f"{family} {seed}")

    def test_the_start_is_clear_of_lava_and_drops(self):
        for family, seed, scene in self.scenes():
            self.assertGreaterEqual(scene.grid.distance_to_hazard(scene.start.x, scene.start.z), S.START_HAZARD_CLEARANCE, f"{family} {seed}")

    def test_nothing_is_built_on_the_parking_cell(self):
        for family, seed, scene in self.scenes():
            self.assertFalse(any(b.rect.contains(*S.PARK_CELL) for b in scene.blocks), f"{family} {seed}")

    def test_a_platform_scene_starts_on_the_platform(self):
        for seed in SEEDS:
            scene = Scene.from_seed("cliff_ledge", seed)
            self.assertEqual(scene.start.y, S.FLOOR_Y + 1 + S.PLATFORM_HEIGHT)
            self.assertTrue(scene.platform.rect.contains(*scene.start.cell))

    def test_the_four_yaws_all_turn_up(self):
        for family in S.FAMILIES:
            self.assertEqual({Scene.from_seed(family, seed).start.yaw for seed in SEEDS}, {0, 90, 180, 270}, family)


def pit_scene(*pits: Block) -> Scene:
    """A platform with the given pits and gold, for judging the pits alone."""
    platform = Block("platform", Rect(890, 100, 904, 114), S.PLATFORM_HEIGHT)
    ground = S.FLOOR_Y + 1 + S.PLATFORM_HEIGHT
    return Scene("x", 0, "", Pose(897.5, ground, 113.5, 0), (platform, *pits, Block("gold", Rect(897, 110, 898, 111))))


class LedgePit(unittest.TestCase):
    """The `cliff_ledge` pit costs time, not the run: a fall into it is scored, and the player can climb out."""

    LEDGE_SEEDS = range(0, 100)

    def scenes(self):
        return [(seed, Scene.from_seed("cliff_ledge", seed)) for seed in self.LEDGE_SEEDS]

    def test_a_player_in_any_pit_cell_can_climb_out_of_every_layout(self):
        for seed, scene in self.scenes():
            self.assertTrue(scene.can_leave_pits(), seed)

    def test_without_its_ledge_the_same_pit_is_a_trap(self):
        for seed, scene in self.scenes():
            deepest = max(b.height for b in scene.of("pit"))
            flat = replace(scene, blocks=tuple(replace(b, height=deepest) if b.kind == "pit" else b for b in scene.blocks))
            self.assertFalse(flat.can_leave_pits(), seed)

    def test_ground_surrounds_the_pit_on_every_side_so_the_way_round_is_wide(self):
        for seed, scene in self.scenes():
            self.assertGreaterEqual(scene.ground_around_pits(), S.GROUND_AROUND_PIT, seed)

    def test_the_pit_is_on_the_line_and_falling_into_it_is_scored_but_standing_on_the_ledge_is_not(self):
        for seed, scene in self.scenes():
            self.assertEqual(scene.line_clearance(), 0, seed)
            self.assertTrue(scene.fell(scene.ground_y - S.LEDGE_PIT_DEPTH), seed)
            self.assertFalse(scene.fell(scene.ground_y - S.LEDGE_PIT_DEPTH + S.STEP_HEIGHT), seed)

    def test_pit_cells_that_a_jump_cannot_climb_are_found_by_hand(self):
        deep = Block("pit", Rect(895, 104, 899, 106), 2)
        ledge = Block("pit", Rect(895, 107, 899, 107), 1)
        shallow = Block("pit", Rect(895, 104, 899, 106), 1)
        self.assertFalse(pit_scene(deep).can_leave_pits())
        self.assertTrue(pit_scene(deep, ledge).can_leave_pits())
        self.assertTrue(pit_scene(shallow).can_leave_pits())

    def test_a_pit_that_opens_onto_the_platform_edge_is_not_a_way_out(self):
        edge_pit = Block("pit", Rect(895, 100, 899, 106), 2)  # reaches the platform's edge, beyond which is a drop of 4
        ledge = Block("pit", Rect(895, 107, 899, 107), 1)
        self.assertFalse(pit_scene(edge_pit).can_leave_pits())
        self.assertTrue(pit_scene(edge_pit, ledge).can_leave_pits())


def built_blocks(scene: Scene) -> dict[tuple[int, int, int], str]:
    """The blocks the scene's commands leave in the box, replaying every fill in order, air included."""
    blocks: dict[tuple[int, int, int], str] = {}
    for command in scene.commands():
        x0, y0, z0, x1, y1, z1, block = re.fullmatch(r"fill (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) (\S+)", command).groups()
        for x in range(int(x0), int(x1) + 1):
            for y in range(int(y0), int(y1) + 1):
                for z in range(int(z0), int(z1) + 1):
                    blocks[x, y, z] = block
    return blocks


class EarlyGame(unittest.TestCase):
    SEEDS = range(0, 60)

    def scenes(self):
        return [(seed, Scene.from_seed("early_game", seed)) for seed in self.SEEDS]

    def test_the_floor_is_grass_where_cliff_ledge_lays_stone(self):
        for seed, scene in self.scenes():
            built = built_blocks(scene)
            self.assertEqual({built[x, S.FLOOR_Y, z] for x in range(880, 921) for z in range(90, 141)}, {"grass_block"}, seed)
        self.assertEqual(Scene.from_seed("cliff_ledge", 3).commands()[0].split()[-1], "stone")

    def test_a_tree_is_a_straight_trunk_of_4_to_6_logs_under_a_canopy_a_player_can_walk_below(self):
        for seed, scene in self.scenes():
            built = built_blocks(scene)
            ground = scene.ground_y
            leaves = {c for c, block in built.items() if block.startswith("oak_leaves")}
            logs = {c for c, block in built.items() if block == "oak_log"}
            self.assertEqual(logs, {(*tree.trunk[:1], y, tree.trunk[1]) for tree in scene.of("tree") for y in range(ground, ground + tree.height)}, seed)
            self.assertTrue(all(S.TREE_LOGS[0] <= tree.height <= S.TREE_LOGS[1] for tree in scene.of("tree")), seed)
            self.assertGreaterEqual(min(y for _, y, _ in leaves), ground + 2, f"seed {seed}: leaves at head height")
            self.assertLessEqual(max(y for _, y, _ in leaves), S.ARENA_BOX[4], seed)

    def test_leaves_never_decay_so_the_scene_holds_still_for_a_run(self):
        self.assertEqual({block for block in built_blocks(Scene.from_seed("early_game", 2)).values() if "leaves" in block}, {"oak_leaves[persistent=true]"})

    def test_the_outcrop_is_bare_stone_above_the_floor_so_cobblestone_needs_a_pickaxe(self):
        for seed, scene in self.scenes():
            (outcrop,) = scene.of("outcrop")
            built = built_blocks(scene)
            for x, z in outcrop.rect.cells():
                self.assertEqual([built[x, y, z] for y in range(scene.ground_y, scene.ground_y + outcrop.height + 1)], ["stone"] * outcrop.height + ["air"], seed)
            self.assertGreaterEqual(len(outcrop.rect.cells()) * outcrop.height, 12, seed)

    def test_nothing_else_is_built_and_the_start_has_head_room(self):
        for seed, scene in self.scenes():
            built = built_blocks(scene)
            sx, sz = scene.start.cell
            self.assertEqual((built[sx, scene.ground_y, sz], built[sx, scene.ground_y + 1, sz]), ("air", "air"), seed)
            placed = {c for b in scene.of("tree") + scene.of("outcrop") for c in b.rect.cells()}
            stray = {(x, y, z) for (x, y, z), block in built.items() if y > S.FLOOR_Y and block != "air" and (x, z) not in placed}
            self.assertEqual(stray, set(), seed)

    def test_trees_are_a_few_blocks_from_the_start_and_one_is_in_view(self):
        for seed, scene in self.scenes():
            trees = scene.of("tree")
            self.assertIn(len(trees), S.TREE_COUNTS, seed)
            self.assertTrue(all(3 <= math.dist((t.trunk[0] + 0.5, t.trunk[1] + 0.5), (scene.start.x, scene.start.z)) <= 10 for t in trees), seed)
            self.assertTrue(any(scene.angle_to(t.trunk[0] + 0.5, t.trunk[1] + 0.5) <= S.VIEW_HALF_ANGLE for t in trees), seed)

    def test_the_family_rule_catches_a_missing_outcrop_overlapping_trees_and_a_gold_block(self):
        scene = Scene.from_seed("early_game", 1)
        without = replace(scene, blocks=tuple(b for b in scene.blocks if b.kind != "outcrop"))
        self.assertTrue(S.problems(without))
        two = next(s for _, s in self.scenes() if len(s.of("tree")) == 2)
        tree = two.of("tree")[0]
        shifted = replace(tree, rect=Rect(tree.rect.x0 + 1, tree.rect.z0, tree.rect.x1 + 1, tree.rect.z1))
        other = two.of("tree")[1]
        self.assertIsNone(S.FAMILY_RULES["early_game"](two))
        self.assertIsNotNone(S.FAMILY_RULES["early_game"](replace(two, blocks=tuple(shifted if b == other else b for b in two.blocks))))
        self.assertEqual(S.problems(with_blocks(scene, Block("gold", Rect(890, 100, 891, 101)))), ["this family has no gold"])

    def test_a_scene_has_no_objective_of_its_own_because_the_task_gives_it(self):
        self.assertEqual({scene.objective for _, scene in self.scenes()}, {""})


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
    LEDGE = Scene.from_seed("cliff_ledge", 0)

    def test_a_ring_of_pit_round_the_gold_is_caught_as_unreachable(self):
        g = self.LEDGE.of("gold")[0].rect
        ring = [Rect(g.x0 - 3, g.z0 - 3, g.x1 + 3, g.z0 - 3), Rect(g.x0 - 3, g.z1 + 3, g.x1 + 3, g.z1 + 3), Rect(g.x0 - 3, g.z0 - 2, g.x0 - 3, g.z1 + 2), Rect(g.x1 + 3, g.z0 - 2, g.x1 + 3, g.z1 + 2)]
        self.assertIn("the gold cannot be reached without touching a hazard", S.problems(with_blocks(self.LEDGE, *(Block("pit", r, 1) for r in ring))))

    def test_a_pit_right_next_to_the_start_is_caught(self):
        x, z = self.LEDGE.start.cell
        self.assertTrue(any("closer than" in p for p in S.problems(with_blocks(self.LEDGE, Block("pit", Rect(x + 1, z, x + 2, z), 1)))))

    def test_a_start_over_a_pit_is_caught(self):
        x, z = self.LEDGE.start.cell
        self.assertIn("the start is on a hazard or a block", S.problems(with_blocks(self.LEDGE, Block("pit", Rect(x, z, x, z), 1))))

    def test_a_block_outside_the_box_is_caught(self):
        self.assertTrue(any("outside the arena box" in p for p in S.problems(with_blocks(self.LEDGE, Block("pit", Rect(915, 135, 925, 138), 1)))))

    def test_a_scene_drawn_for_one_family_fails_the_other_familys_rules(self):
        self.assertTrue(S.problems(replace(self.LEDGE, family="early_game")))
        self.assertTrue(S.problems(replace(Scene.from_seed("early_game", 0), family="cliff_ledge")))


if __name__ == "__main__":
    unittest.main()
