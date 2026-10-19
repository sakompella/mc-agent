import math
import random
import unittest
from collections.abc import Callable

from liveeval import area as area_file
from liveeval import survey
from liveeval.area import SURFACE_BLOCKS, Waypoint
from liveeval.scene import VIEW_HALF_ANGLE, Pose, facing
from liveeval.survey import FLUIDS, NoGround, RconTerrain, SurveyError

CENTRE = (1000, 300)  # well away from the arena box
BOUNDS = (CENTRE[0] - 120, CENTRE[1] - 120, CENTRE[0] + 120, CENTRE[1] + 120)
SEEDS = range(8)


class FakeTerrain:
    """Ground given as a function (x, z) -> (surface y, name) or None for no ground. Air above, and `names` below the surface do not matter."""

    def __init__(self, ground: Callable[[int, int], tuple[int, str] | None]) -> None:
        self.ground = ground

    def height(self, x: int, z: int) -> int:
        cell = self.ground(x, z)
        if cell is None:
            raise NoGround(f"{x} {z}")
        return cell[0]

    def name(self, x: int, y: int, z: int) -> str:
        cell = self.ground(x, z)
        return cell[1] if cell is not None and cell[0] == y else "other"

    def block(self, x: int, y: int, z: int) -> str:
        return self.name(x, y, z)

    def wet(self, x: int, y: int, z: int) -> bool:
        return self.name(x, y, z) in FLUIDS

    def air(self, x: int, y: int, z: int) -> bool:
        cell = self.ground(x, z)
        return cell is None or y > cell[0]


def flat(x: int, z: int) -> tuple[int, str]:
    return 70, "grass_block"


def rolling(x: int, z: int) -> tuple[int, str]:
    """Gentle hills, 1 block of height in about 8 blocks, with some stone."""
    h = 70 + round(2.5 * math.sin(x / 11) + 2.5 * math.sin(z / 13))
    return h, "stone" if (x // 7 + z // 5) % 5 == 0 else "grass_block"


def with_lakes(base: Callable[[int, int], tuple[int, str]]) -> Callable[[int, int], tuple[int, str]]:
    lakes = [(CENTRE[0] + 20, CENTRE[1] + 10, 9), (CENTRE[0] - 30, CENTRE[1] - 25, 12), (CENTRE[0] + 5, CENTRE[1] - 40, 7)]

    def ground(x: int, z: int) -> tuple[int, str]:
        wet = any(math.hypot(x - lx, z - lz) <= r for lx, lz, r in lakes)
        return (68, "water") if wet else base(x, z)

    return ground


def start_pose(terrain: FakeTerrain, seed: int) -> Pose:
    return survey.find_start(terrain, CENTRE, random.Random(seed))


class Geometry(unittest.TestCase):
    def test_a_bearing_looks_along_the_vector_it_came_from(self):
        rng = random.Random(1)
        for _ in range(200):
            dx, dz = rng.uniform(-30, 30), rng.uniform(-30, 30)
            fx, fz = facing(survey.bearing(dx, dz))
            norm = math.hypot(dx, dz)
            self.assertAlmostEqual(fx, dx / norm, places=9)
            self.assertAlmostEqual(fz, dz / norm, places=9)

    def test_the_turn_between_two_yaws_is_symmetric_and_at_most_180(self):
        rng = random.Random(2)
        for _ in range(200):
            a, b = rng.uniform(-400, 400), rng.uniform(-400, 400)
            self.assertAlmostEqual(survey.turn_between(a, b), survey.turn_between(b, a))
            self.assertTrue(0 <= survey.turn_between(a, b) <= 180)
        self.assertAlmostEqual(survey.turn_between(170, -170), 20)

    def test_a_target_ahead_is_in_view_and_one_behind_or_beside_is_not(self):
        self.assertFalse(survey.out_of_view(0, (0, 0), (0, 15)))  # yaw 0 faces +z
        self.assertTrue(survey.out_of_view(0, (0, 0), (0, -15)))
        self.assertTrue(survey.out_of_view(0, (0, 0), (15, 0)))
        edge = VIEW_HALF_ANGLE
        inside = (-15 * math.sin(math.radians(edge - 3)), 15 * math.cos(math.radians(edge - 3)))
        outside = (-15 * math.sin(math.radians(edge + 3)), 15 * math.cos(math.radians(edge + 3)))
        self.assertFalse(survey.out_of_view(0, (0, 0), inside))
        self.assertTrue(survey.out_of_view(0, (0, 0), outside))


class PatchAt(unittest.TestCase):
    def test_a_flat_patch_of_plain_blocks_qualifies_and_names_its_blocks_in_order(self):
        self.assertEqual(survey.patch_at(FakeTerrain(flat), 10, 20), Waypoint(10, 20, 70, ("grass_block",) * 4))
        names = {(10, 20): "coarse_dirt", (11, 20): "stone", (10, 21): "podzol", (11, 21): "granite"}
        mixed = survey.patch_at(FakeTerrain(lambda x, z: (70, names.get((x, z), "grass_block"))), 10, 20)
        self.assertEqual(mixed.blocks, ("coarse_dirt", "stone", "podzol", "granite"))

    def test_one_cell_a_block_higher_disqualifies_it(self):
        self.assertIsNone(survey.patch_at(FakeTerrain(lambda x, z: (71 if (x, z) == (11, 21) else 70, "grass_block")), 10, 20))

    def test_a_block_that_is_not_plain_disqualifies_it(self):
        for name in ("other", "water", "lava"):
            self.assertIsNone(survey.patch_at(FakeTerrain(lambda x, z: (70, name if (x, z) == (10, 21) else "grass_block")), 10, 20), name)

    def test_fluid_within_two_cells_disqualifies_it_and_three_cells_away_does_not(self):
        for fluid in FLUIDS:
            near = FakeTerrain(lambda x, z: (70, fluid) if (x, z) == (8, 18) else flat(x, z))  # two cells from the corner, diagonally
            far = FakeTerrain(lambda x, z: (70, fluid) if (x, z) == (7, 20) else flat(x, z))  # three cells
            self.assertIsNone(survey.patch_at(near, 10, 20), fluid)
            self.assertIsNotNone(survey.patch_at(far, 10, 20), fluid)

    def test_something_in_the_two_blocks_above_disqualifies_it(self):
        class Roofed(FakeTerrain):
            def air(self, x: int, y: int, z: int) -> bool:
                return super().air(x, y, z) and not (x == 11 and z == 20 and y == 72)

        self.assertIsNone(survey.patch_at(Roofed(flat), 10, 20))

    def test_a_column_with_no_ground_disqualifies_it(self):
        self.assertIsNone(survey.patch_at(FakeTerrain(lambda x, z: None if (x, z) == (12, 20) else flat(x, z)), 10, 20))


class Walkable(unittest.TestCase):
    def test_a_step_of_one_block_is_walkable_and_two_is_not(self):
        step = lambda rise: FakeTerrain(lambda x, z: (70 + (rise if x >= 1005 else 0), "grass_block"))  # noqa: E731
        self.assertTrue(survey.walkable(step(1), (1000.5, 300.5), (1012.0, 300.5)))
        self.assertFalse(survey.walkable(step(2), (1000.5, 300.5), (1012.0, 300.5)))

    def test_water_on_the_way_is_not_walkable(self):
        pond = FakeTerrain(lambda x, z: (70, "water") if 1004 <= x <= 1006 else flat(x, z))
        self.assertFalse(survey.walkable(pond, (1000.5, 300.5), (1012.0, 300.5)))

    def test_a_gap_in_the_ground_is_not_walkable(self):
        self.assertFalse(survey.walkable(FakeTerrain(lambda x, z: None if x == 1005 else flat(x, z)), (1000.5, 300.5), (1012.0, 300.5)))


def check_survey(testcase: unittest.TestCase, terrain: FakeTerrain, found: survey.Survey, label: str) -> None:
    here = (found.start.x, found.start.z)
    for i, w in enumerate(found.waypoints):
        where = f"{label} waypoint {i}"
        patch, ring = survey.ring_and_patch(w.x, w.z)
        testcase.assertEqual({terrain.ground(x, z)[0] for x, z in patch}, {w.y}, where)
        testcase.assertTrue(all(name in SURFACE_BLOCKS for name in w.blocks), where)
        testcase.assertEqual(w.blocks, tuple(terrain.ground(x, z)[1] for x, z in patch), where)
        testcase.assertFalse(any(terrain.ground(x, z)[1] in FLUIDS for x, z in ring), f"{where} has fluid within 2 cells")
        testcase.assertTrue(BOUNDS[0] <= w.x and w.x + 1 <= BOUNDS[2] and BOUNDS[1] <= w.z and w.z + 1 <= BOUNDS[3], where)
        testcase.assertTrue(10 <= math.dist(here, w.centre) <= 25, f"{where} is {math.dist(here, w.centre):.1f} from the one before")
        testcase.assertTrue(all(math.dist(w.centre, o.centre) >= 6 for o in found.waypoints[:i]), where)
        steps = 4 * math.ceil(math.dist(here, w.centre))
        columns = [(math.floor(here[0] + (w.centre[0] - here[0]) * k / steps), math.floor(here[1] + (w.centre[1] - here[1]) * k / steps)) for k in range(steps + 1)]
        ys = [terrain.ground(x, z)[0] for x, z in columns]
        testcase.assertTrue(all(abs(a - b) <= 1 for a, b in zip(ys, ys[1:])), f"{where}: the ground on the way jumps")
        testcase.assertFalse(any(terrain.ground(x, z)[1] in FLUIDS for x, z in columns), f"{where}: fluid on the way")
        here = w.centre


class SurveyWaypoints(unittest.TestCase):
    def run_survey(self, ground, seed: int, count: int = 40) -> tuple[FakeTerrain, survey.Survey]:
        terrain = FakeTerrain(ground)
        found = survey.survey_waypoints(terrain, start_pose(terrain, seed), count, random.Random(seed), BOUNDS)
        return terrain, found

    def test_every_waypoint_obeys_every_rule_on_flat_hilly_and_lake_terrain(self):
        for label, ground in (("flat", flat), ("rolling", rolling), ("flat with lakes", with_lakes(flat)), ("rolling with lakes", with_lakes(rolling))):
            for seed in SEEDS:
                terrain, found = self.run_survey(ground, seed)
                self.assertGreaterEqual(len(found.waypoints), 20, f"{label} seed {seed}")
                check_survey(self, terrain, found, f"{label} seed {seed}")

    def test_about_half_the_waypoints_start_out_of_view(self):
        for seed in SEEDS:
            _, found = self.run_survey(flat, seed)
            self.assertEqual(len(found.waypoints), 40)
            self.assertTrue(0.35 <= found.out_of_view_share <= 0.65, f"seed {seed}: {found.out_of_view_share:.2f}")

    def test_the_same_seed_gives_the_same_list_and_another_seed_another(self):
        a = self.run_survey(with_lakes(rolling), 3)[1].waypoints
        self.assertEqual(a, self.run_survey(with_lakes(rolling), 3)[1].waypoints)
        self.assertNotEqual(a, self.run_survey(with_lakes(rolling), 4)[1].waypoints)

    def test_a_small_island_gives_fewer_waypoints_than_asked_and_stops(self):
        island = lambda x, z: flat(x, z) if math.hypot(x - CENTRE[0], z - CENTRE[1]) <= 22 else None  # noqa: E731
        terrain, found = self.run_survey(island, 0, count=40)
        self.assertTrue(2 <= len(found.waypoints) < 40)
        check_survey(self, terrain, found, "island")

    def test_no_qualifying_patch_near_the_centre_is_an_error(self):
        sea = FakeTerrain(lambda x, z: (62, "water"))
        with self.assertRaises(SurveyError):
            survey.find_start(sea, CENTRE, random.Random(0))

    def test_the_out_of_view_share_counts_from_the_starts_facing(self):
        start = Pose(0.0, 71.0, 0.0, 0)  # faces +z
        ahead, behind = Waypoint(-1, 14, 70, ("stone",) * 4), Waypoint(-1, -16, 70, ("stone",) * 4)
        self.assertEqual(survey.out_of_view_share(start, [ahead]), 0.0)
        self.assertEqual(survey.out_of_view_share(start, [behind]), 1.0)
        self.assertEqual(survey.out_of_view_share(start, []), 0.0)


class FakeWorldRcon:
    """Answers `execute if block`, `seed` and `forceload` for a world given as a function (x, y, z) -> block name. Chunks unload until `loaded_after` asks."""

    def __init__(self, block_at: Callable[[int, int, int], str], loaded_after: int = 0) -> None:
        self.block_at, self.loaded_after, self.sent, self.asks = block_at, loaded_after, [], 0

    def command(self, text: str) -> str:
        self.sent.append(text)
        if text.startswith("execute if block"):
            self.asks += 1
            if self.asks <= self.loaded_after:
                return "That position is not loaded"
            _, _, _, x, y, z, block = text.split()
            return "Test passed" if self.block_at(int(x), int(y), int(z)) == block.removeprefix("minecraft:") else "Test failed"
        if text == "seed":
            return "Seed: [424242]"
        return "ok"


def world(ground: Callable[[int, int], tuple[int, str] | None]) -> Callable[[int, int, int], str]:
    def block_at(x: int, y: int, z: int) -> str:
        cell = ground(x, z)
        if cell is None:
            return "air"
        return cell[1] if y == cell[0] else "air" if y > cell[0] else "stone"

    return block_at


class RconTerrainTest(unittest.TestCase):
    def test_the_search_finds_the_surface_from_a_guess_above_or_below_it(self):
        hill = lambda x, z: (80 if x >= 10 else 70, "grass_block")  # noqa: E731
        for guess in (60, 70, 71, 95):
            terrain = RconTerrain(FakeWorldRcon(world(hill)), guess)
            self.assertEqual((terrain.height(0, 0), terrain.height(12, 0)), (70, 80), f"guess {guess}")

    def test_a_column_with_no_ground_raises_after_the_search_range(self):
        terrain = RconTerrain(FakeWorldRcon(lambda x, y, z: "air"), 70)
        with self.assertRaises(NoGround):
            terrain.height(0, 0)

    def test_blocks_are_named_and_fluids_found(self):
        names = {(0, 0): "coarse_dirt", (1, 0): "water", (2, 0): "lava", (3, 0): "obsidian"}
        terrain = RconTerrain(FakeWorldRcon(world(lambda x, z: (70, names.get((x, z), "grass_block")))), 70)
        self.assertEqual([terrain.block(x, 70, 0) for x in range(5)], ["coarse_dirt", "water", "lava", "other", "grass_block"])
        self.assertEqual([terrain.wet(x, 70, 0) for x in range(5)], [False, True, True, False, False])
        self.assertTrue(terrain.air(0, 71, 0))
        self.assertFalse(terrain.air(0, 70, 0))

    def test_an_answer_is_asked_once(self):
        rcon = FakeWorldRcon(world(flat))
        terrain = RconTerrain(rcon, 70)
        terrain.height(0, 0)
        terrain.block(0, 70, 0)
        asked = rcon.asks
        terrain.height(0, 0)
        terrain.block(0, 70, 0)
        self.assertEqual(rcon.asks, asked)

    def test_an_unloaded_chunk_is_waited_for_and_then_answers(self):
        sleeps = []
        terrain = RconTerrain(FakeWorldRcon(world(flat), loaded_after=3), 70, sleep=sleeps.append)
        self.assertEqual(terrain.height(0, 0), 70)
        self.assertEqual(len(sleeps), 3)

    def test_a_chunk_that_never_loads_is_an_error_not_a_hang(self):
        terrain = RconTerrain(FakeWorldRcon(world(flat), loaded_after=10**6), 70, sleep=lambda _: None)
        with self.assertRaises(survey.ChunkNotLoaded):
            terrain.height(0, 0)

    def test_a_reply_that_is_not_a_test_result_is_an_error(self):
        class Odd(FakeWorldRcon):
            def command(self, text: str) -> str:
                return "Unknown or incomplete command"

        with self.assertRaises(SurveyError):
            RconTerrain(Odd(world(flat)), 70).air(0, 70, 0)


class BuildArea(unittest.TestCase):
    def test_it_returns_a_valid_area_with_the_worlds_seed_and_releases_the_forceload(self):
        rcon = FakeWorldRcon(world(with_lakes(rolling)))
        built = survey.build_area(rcon, "t", CENTRE, 60, 20, 1, 72)
        self.assertEqual((len(built.waypoints), built.world_seed), (20, 424242))
        self.assertEqual(area_file.parse(built.row()), built)
        block_at = world(with_lakes(rolling))
        for w in built.waypoints:
            for (x, y, z), name in zip(w.cells, w.blocks):
                self.assertEqual((block_at(x, y, z), block_at(x, y + 1, z)), (name, "air"), "the waypoint's y is the layer of its blocks, with air above")
        adds = [c for c in rcon.sent if c.startswith("forceload add")]
        removes = [c for c in rcon.sent if c.startswith("forceload remove")]
        self.assertEqual([c.split(" ", 2)[2] for c in adds], [c.split(" ", 2)[2] for c in removes])
        self.assertEqual(rcon.sent[0], adds[0])

    def test_the_forceload_is_released_when_the_survey_fails(self):
        rcon = FakeWorldRcon(world(lambda x, z: (62, "water")))
        with self.assertRaises(SurveyError):
            survey.build_area(rcon, "t", CENTRE, 60, 20, 1, 72)
        self.assertTrue(rcon.sent[-1].startswith("forceload remove"))

    def test_an_area_that_comes_near_the_arena_is_refused_before_anything_is_sent(self):
        for centre in ((1011, 115), (900, 200), (900, 20), (810, 115), (2900, 115)):  # radius 60 and the margins: each box meets the arena box (880..920 by 90..140), its backup (2880..2920 by 90..140) or their 8 block clearance, in chunks
            rcon = FakeWorldRcon(world(flat))
            with self.assertRaisesRegex(SurveyError, "arena", msg=str(centre)):
                survey.build_area(rcon, "t", centre, 60, 20, 1, 72)
            self.assertEqual(rcon.sent, [])
        far = FakeWorldRcon(world(flat))
        survey.build_area(far, "t", (1012, 115), 60, 10, 1, 72)  # the box starts at 944, the first chunk past the arena's 928 (chunk 58 ends at 943)

    def test_a_radius_over_the_forceload_limit_is_refused_before_anything_is_sent(self):
        rcon = FakeWorldRcon(world(flat))
        with self.assertRaises(SurveyError):
            survey.build_area(rcon, "t", CENTRE, 300, 20, 1, 72)
        self.assertEqual(rcon.sent, [])

    def test_too_few_waypoints_is_an_error_that_says_what_to_change(self):
        tiny = lambda x, z: flat(x, z) if math.hypot(x - CENTRE[0], z - CENTRE[1]) <= 8 else None  # noqa: E731
        with self.assertRaisesRegex(SurveyError, "widen --radius"):
            survey.build_area(FakeWorldRcon(world(tiny)), "t", CENTRE, 60, 20, 1, 72)


if __name__ == "__main__":
    unittest.main()
