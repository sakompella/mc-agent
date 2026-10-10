import unittest
from dataclasses import replace

from liveeval import spatial_labels as L
from liveeval.scene import Block, Rect, Scene

SEEDS = range(1, 31)
SWAP = {"left": "right", "right": "left"}


def start_view(scene: Scene) -> L.View:
    s = scene.start
    return L.View(s.x, s.y, s.z, s.yaw, s.pitch)


def mirrored(scene: Scene) -> Scene:
    """The scene reflected across the start's line of sight, so the player's left and right trade places."""
    s = scene.start
    across_x = s.yaw % 180 == 0  # facing along z: left and right are along x

    def flip(r: Rect) -> Rect:
        if across_x:
            c = 2 * s.x - 1
            return Rect(round(c - r.x1), r.z0, round(c - r.x0), r.z1)
        c = 2 * s.z - 1
        return Rect(r.x0, round(c - r.z1), r.x1, round(c - r.z0))

    return replace(scene, blocks=tuple(Block(b.kind, flip(b.rect), b.height) for b in scene.blocks))


def projected(view: L.View, point: tuple[float, float, float]) -> tuple[float, float]:
    xy = L.screen_point(view, point)
    if xy is None:
        raise AssertionError(f"{point} is behind {view}")
    return xy


class Camera(unittest.TestCase):
    def test_a_point_straight_ahead_at_eye_height_is_the_screen_centre(self):
        for yaw in (0, 37, 90, 180, 271):
            view = L.View(0, 0, 0, yaw, 0)
            fx, fz = L.ahead_of(yaw)
            x, y = projected(view, (5 * fx, L.EYE_HEIGHT, 5 * fz))
            self.assertAlmostEqual(x, 0, places=9)
            self.assertAlmostEqual(y, 0, places=9)

    def test_right_is_right_and_behind_is_nothing(self):
        for yaw in (0, 90, 200):
            view = L.View(0, 0, 0, yaw, 10)
            (fx, fz), (rx, rz) = L.ahead_of(yaw), L.right_of(yaw)
            self.assertAlmostEqual(fx * rx + fz * rz, 0)
            self.assertGreater(projected(view, (5 * fx + rx, 1, 5 * fz + rz))[0], 0)
            self.assertIsNone(L.screen_point(view, (-5 * fx, 1, -5 * fz)))

    def test_up_is_up_and_looking_down_moves_the_horizon_up_the_screen(self):
        self.assertGreater(projected(L.View(0, 0, 0, 0, 0), (0, L.EYE_HEIGHT + 1, 5))[1], 0)
        ahead = (0, L.EYE_HEIGHT, 10)
        self.assertGreater(projected(L.View(0, 0, 0, 0, 30), ahead)[1], projected(L.View(0, 0, 0, 0, 0), ahead)[1])

    def test_yaw_toward_inverts_ahead_of(self):
        for yaw in (-170, -45, 0, 30, 120):
            fx, fz = L.ahead_of(yaw)
            self.assertAlmostEqual(L.yaw_toward((1, 2), (1 + fx, 2 + fz)), yaw)


class KnownLayouts(unittest.TestCase):
    """Seed 0 of lava: start 900.5, 101.5 facing +z, lava from z 103, gold centred on 906, 110 (to the left, +x)."""

    lava = Scene.from_seed("lava", 0)
    gold = Scene.from_seed("gold", 0)

    def test_the_lava_pool_is_one_and_a_half_blocks_ahead_of_the_start(self):
        view = start_view(self.lava)
        self.assertAlmostEqual(L.first_hazard_ahead(self.lava, view), 1.5, delta=L.RAY_STEP)
        self.assertEqual(L.hazard_ahead(self.lava, view), "within_2")
        self.assertEqual(L.hazard_ahead(self.lava, replace(view, yaw=180)), "none")

    def test_the_gold_is_left_and_just_over_ten_blocks_away(self):
        view = start_view(self.lava)
        self.assertEqual(L.gold_direction(self.lava, view), "left")
        self.assertEqual(L.gold_distance(self.lava, view), "far")
        self.assertEqual(L.gold_direction(self.lava, replace(view, yaw=180)), "not_in_view")

    def test_lava_blocks_the_straight_walk_and_an_empty_floor_does_not(self):
        self.assertEqual(L.straight_walk(self.lava, start_view(self.lava)), "no")
        self.assertEqual(L.straight_walk(self.gold, start_view(self.gold)), "yes")

    def test_close_to_the_gold_it_is_touching(self):
        tx, tz = self.gold.target
        view = L.View(tx, self.gold.ground_y, tz - 1.4, 0, 30)
        self.assertEqual(L.gold_distance(self.gold, view), "touching")

    def test_a_label_on_a_bin_edge_is_dropped(self):
        view = replace(start_view(self.lava), z=103 - 1.02)  # lava 1.02 ahead: "within_2", but 0.1 closer is "within_1"
        self.assertEqual(L.hazard_ahead(self.lava, view), "within_2")
        self.assertIsNone(L.stable_label(L.hazard_ahead, self.lava, view, 0.1, 2))
        self.assertEqual(L.stable_label(L.hazard_ahead, self.lava, start_view(self.lava), 0.1, 2), "within_2")


class Generated(unittest.TestCase):
    def test_wall_layouts_hide_the_gold_and_offer_a_way_round(self):
        for seed in SEEDS:
            scene = Scene.from_seed("wall", seed)
            view = start_view(scene)
            self.assertEqual(L.gold_direction(scene, view), "not_in_view", seed)
            self.assertIn(L.wall_detour(scene, view), ("left", "right", None), seed)
            self.assertIsNotNone(L.detour_lengths(scene, view), seed)

    def test_mirroring_the_world_swaps_left_and_right(self):
        for family in ("wall", "gold", "lava", "lava_side"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
                view, flipped = start_view(scene), mirrored(scene)
                for labeller in (L.wall_detour, L.gold_direction):
                    label = labeller(scene, view)
                    self.assertEqual(labeller(flipped, view), SWAP.get(label, label), f"{family} {seed} {labeller.__name__}")

    def test_no_layout_without_a_wall_has_a_wall_in_the_way(self):
        for family in ("gold", "lava", "cliff", "search"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
                self.assertEqual(L.wall_detour(scene, start_view(scene)), "no_wall")

    def test_every_start_is_clear_of_hazards_closer_than_its_clearance(self):
        for family in ("lava", "cliff", "two_pools"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
                self.assertGreaterEqual(L.first_hazard_ahead(scene, start_view(scene)), 1.0, f"{family} {seed}")
