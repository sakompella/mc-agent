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
        for family in ("cliff", "cliff_ledge"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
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
            for family in ("gold", "lava", "lava_side", "two_pools", "cliff", "cliff_ledge"):
                self.assertTrue(Scene.from_seed(family, seed).target_in_view(), f"{family} {seed}")

    def test_two_pools_has_two_pools_and_cliff_has_a_pit_in_the_way(self):
        for seed in SEEDS:
            self.assertEqual(len(Scene.from_seed("two_pools", seed).of("lava")), 2)
            self.assertEqual(Scene.from_seed("cliff", seed).line_clearance(), 0)
            self.assertEqual(Scene.from_seed("cliff_ledge", seed).line_clearance(), 0)

    def test_a_wall_makes_the_walk_longer_than_the_open_floor(self):
        for seed in SEEDS:
            scene = Scene.from_seed("wall", seed)
            open_floor = replace(scene, blocks=tuple(b for b in scene.blocks if b.kind != "wall"))
            self.assertGreater(scene.path_length(), open_floor.path_length())

    def test_a_doorway_is_the_way_through_its_wall(self):
        for seed in SEEDS:
            scene = Scene.from_seed("doorway", seed)
            a, b = (w.rect for w in scene.of("wall"))
            along_x = a.z0 == a.z1 == b.z0
            gap = Rect(min(a.x1, b.x1) + 1, a.z0, max(a.x0, b.x0) - 1, a.z0) if along_x else Rect(a.x0, min(a.z1, b.z1) + 1, a.x0, max(a.z0, b.z0) - 1)
            closed = with_blocks(scene, Block("wall", gap, S.WALL_HEIGHT))
            self.assertGreater(closed.path_length(), scene.path_length(), seed)

    def test_two_walls_in_different_rows_or_without_a_gap_are_no_doorway(self):
        scene = Scene.from_seed("doorway", 1)
        a, b = scene.of("wall")
        moved = replace(b, rect=Rect(b.rect.x0, b.rect.z0 + 1, b.rect.x1, b.rect.z1 + 1) if a.rect.z0 == a.rect.z1 else Rect(b.rect.x0 + 1, b.rect.z0, b.rect.x1 + 1, b.rect.z1))
        joined = replace(b, rect=Rect(min(a.rect.x0, b.rect.x0), min(a.rect.z0, b.rect.z0), max(a.rect.x1, b.rect.x1), max(a.rect.z1, b.rect.z1)))
        for walls in ((a, moved), (a, joined)):
            changed = replace(scene, blocks=tuple(blk for blk in scene.blocks if blk.kind != "wall") + walls)
            self.assertIsNotNone(S.FAMILY_RULES["doorway"](changed))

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

    def test_the_four_deep_pit_of_the_cliff_family_cannot_be_climbed_out_of(self):
        for seed in range(0, 30):
            self.assertFalse(Scene.from_seed("cliff", seed).can_leave_pits(), seed)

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

    def test_the_floor_is_grass_where_every_other_family_lays_stone(self):
        for seed, scene in self.scenes():
            built = built_blocks(scene)
            self.assertEqual({built[x, S.FLOOR_Y, z] for x in range(880, 921) for z in range(90, 141)}, {"grass_block"}, seed)
        self.assertEqual(Scene.from_seed("gold", 3).commands()[0].split()[-1], "stone")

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

    def test_the_family_rule_catches_a_ring_of_walls_round_the_outcrop(self):
        scene = Scene.from_seed("early_game", 1)
        r = scene.of("outcrop")[0].rect
        ring = [Rect(r.x0 - 1, r.z0 - 1, r.x1 + 1, r.z0 - 1), Rect(r.x0 - 1, r.z1 + 1, r.x1 + 1, r.z1 + 1), Rect(r.x0 - 1, r.z0, r.x0 - 1, r.z1), Rect(r.x1 + 1, r.z0, r.x1 + 1, r.z1)]
        self.assertTrue(any("reachable on foot" in p for p in S.problems(with_blocks(scene, *(Block("wall", w, S.WALL_HEIGHT) for w in ring)))))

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
