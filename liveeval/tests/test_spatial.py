import json
import math
import os
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

from liveeval import spatial as P
from liveeval import spatial_labels as L
from liveeval import spatial_models as M
from liveeval import scene as S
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


def estimate(ticks: list[P.Tick], wall: float) -> P.PoseEstimate:
    pose = P.pose_at(ticks, wall)
    if pose is None:
        raise AssertionError(f"no pose at {wall}")
    return pose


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

    def test_the_view_half_angles_reach_the_screen_edges(self):
        for yaw in (0, 37, 90, 200):
            view = L.View(0, 0, 0, yaw, 0)
            for side in (-1, 1):
                bearing = yaw + side * S.VIEW_HALF_ANGLE
                fx, fz = L.ahead_of(bearing)
                self.assertAlmostEqual(projected(view, (5 * fx, L.EYE_HEIGHT, 5 * fz))[0], side, places=9)


class KnownLayouts(unittest.TestCase):
    """Seed 0 of lava: start 900.5, 101.5 facing +z, lava from z 103, gold centred on 906, 110 (to the left, +x)."""

    lava = Scene.from_seed("lava", 0)
    gold = Scene.from_seed("gold", 0)

    def test_the_lava_pool_is_one_and_a_half_blocks_ahead_of_the_start(self):
        view = start_view(self.lava)
        self.assertAlmostEqual(L.first_hazard_ahead(self.lava, view) or 0, 1.5, delta=L.RAY_STEP)
        self.assertEqual(L.hazard_ahead(self.lava, view), "within_2")
        self.assertEqual(L.hazard_ahead(self.lava, replace(view, yaw=180)), "none")

    def test_the_gold_is_left_and_too_close_to_ten_blocks_to_call_far(self):
        view = replace(start_view(self.lava), yaw=15)  # from the start yaw the gold sits on the left third's edge
        self.assertEqual(L.gold_direction(self.lava, view), "left")
        self.assertIsNone(L.gold_distance(self.lava, view))  # 10.1 blocks
        self.assertEqual(L.gold_distance(self.lava, replace(view, z=view.z - 2)), "far")
        self.assertEqual(L.gold_direction(self.lava, replace(view, yaw=180)), "not_in_view")

    def test_lava_blocks_the_straight_walk_and_an_empty_floor_does_not(self):
        self.assertEqual(L.straight_walk(self.lava, replace(start_view(self.lava), yaw=15)), "no")
        self.assertEqual(L.straight_walk(self.gold, replace(start_view(self.gold), yaw=15)), "yes")

    def test_close_to_the_gold_it_is_touching(self):
        tx, tz = self.gold.target
        view = L.View(tx, self.gold.ground_y, tz - 1.2, 0, 30)
        self.assertEqual(L.gold_distance(self.gold, view), "touching")

    def test_a_label_on_a_bin_edge_is_dropped(self):
        view = replace(start_view(self.lava), z=103 - 1.12)  # lava 1.12 ahead: "within_2", but 0.1 closer is too near the edge
        self.assertEqual(L.hazard_ahead(self.lava, view), "within_2")
        self.assertIsNone(L.stable_label(L.hazard_ahead, self.lava, view, 0.1, 2))
        self.assertEqual(L.stable_label(L.hazard_ahead, self.lava, start_view(self.lava), 0.1, 2), "within_2")


    def test_no_hazard_label_where_the_walk_leaves_the_arena(self):
        edge = L.View(S.ARENA_BOX[0] + 1.5, self.gold.ground_y, 120.5, 90, 5)  # facing -x, the box edge 1.5 blocks ahead
        self.assertIsNone(L.hazard_ahead(self.gold, edge))
        self.assertEqual(L.hazard_ahead(self.gold, replace(edge, yaw=-90)), "none")

    def test_no_distance_label_within_a_tenth_of_a_bin_edge(self):
        for ahead in (0.95, 1.05, 1.9, 2.1, 3.7, 4.3):
            self.assertIsNone(L.hazard_ahead(self.lava, replace(start_view(self.lava), z=103 - ahead)), ahead)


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
        for family in ("gold", "lava", "cliff", "cliff_ledge", "search"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
                self.assertEqual(L.wall_detour(scene, start_view(scene)), "no_wall")

    def test_the_gold_on_a_step_is_labelled_at_its_height_and_the_step_top_is_ground(self):
        for seed in SEEDS:
            scene = Scene.from_seed("step_beside", seed)
            step = scene.of("step")[0].rect
            self.assertEqual(L.gold_centre(scene)[1], scene.ground_y + 1.5, seed)
            self.assertNotEqual(L.gold_visibility(scene, start_view(scene)), "none", seed)
            on_top = L.View(step.x0 + 0.5, scene.ground_y + 1, step.z0 + 0.5, 0, 5)
            self.assertTrue(L.on_ground_level(scene, on_top), seed)
            self.assertFalse(L.on_ground_level(scene, replace(on_top, y=scene.ground_y + 1.4)), seed)
            self.assertIn((step.x0, scene.ground_y, step.z0), L._occluders(scene))

    def test_a_pit_is_solid_below_its_floor_and_open_above_it(self):
        scene = Scene.from_seed("cliff_ledge", 1)
        solid = L._occluders(scene)
        for block in scene.of("pit"):
            x, z = block.rect.x0, block.rect.z0
            self.assertIn((x, scene.ground_y - block.height - 1, z), solid)
            self.assertNotIn((x, scene.ground_y - block.height, z), solid)

    def test_a_doorway_gets_no_way_round_label(self):
        for seed in SEEDS:
            scene = Scene.from_seed("doorway", seed)
            self.assertIsNone(L.wall_detour(scene, start_view(scene)), seed)

    def test_every_start_is_clear_of_hazards_closer_than_its_clearance(self):
        for family in ("lava", "cliff", "cliff_ledge", "two_pools"):
            for seed in SEEDS:
                scene = Scene.from_seed(family, seed)
                distance = L.first_hazard_ahead(scene, start_view(scene))
                self.assertTrue(distance is None or distance >= 1.0, f"{family} {seed}")


def tick(t: float, x: float, yaw: float = 0, on_ground: bool = True) -> P.Tick:
    return P.Tick(t, L.View(x, 77, 0, yaw, 5), on_ground)


class Pose(unittest.TestCase):
    def test_the_nearest_tick_with_the_motion_around_it(self):
        ticks = [tick(i * 0.05, i * 0.2) for i in range(20)]
        pose = estimate(ticks, 0.51)
        self.assertAlmostEqual(pose.view.x, 2.0)
        self.assertAlmostEqual(pose.step, 0.1 + 0.6, places=6)  # three ticks either side, 0.2 blocks each
        self.assertTrue(pose.steady)

    def test_no_tick_near_the_capture_means_no_pose(self):
        self.assertIsNone(P.pose_at([tick(0, 0), tick(5, 0)], 2.5))

    def test_a_turn_or_a_jump_near_the_capture_widens_or_voids_the_label(self):
        turning = estimate([tick(0, 0, 0), tick(0.05, 0, 90)], 0.0)
        self.assertGreaterEqual(turning.turn, 90)
        self.assertFalse(estimate([tick(0, 0), tick(0.05, 0, on_ground=False)], 0.0).steady)


def item(run: str, wall: float, x: float = 0, yaw: float = 0, **labels: str) -> P.Item:
    return P.Item(f"{run}/{wall}/{x}/{yaw}", run, f"{run}/{wall}.png", "gold", 0, wall, {"x": x, "y": 77, "z": 0, "yaw": yaw, "pitch": 5}, 0.1, 2, labels or {"gold_direction": "left"})


class Select(unittest.TestCase):
    def test_no_two_frames_share_a_run_second_or_a_view(self):
        items = [item(f"r{r}", t / 4, x=(t % 3) * 0.2, yaw=(t * 7) % 360) for r in range(4) for t in range(200)]
        chosen = P.select(items, 60)
        self.assertEqual(len({(i.run, math.floor(i.captured_wall)) for i in chosen}), len(chosen))
        self.assertFalse(any(a.run == b.run and P.same_view(a, b) for a in chosen for b in chosen if a is not b))
        self.assertLessEqual(max(sum(i.run == r for i in chosen) for r in {i.run for i in chosen}), P.MAX_PER_RUN)

    def test_rare_labels_are_taken_first(self):
        common = [item(f"r{r}", t, yaw=t * 20) for r in range(10) for t in range(10)]
        rare = [item("rare", 0.0, gold_direction="right")]
        self.assertIn(rare[0], P.select(common + rare, 5))


class Captures(unittest.TestCase):
    def test_both_log_formats_give_frames_with_capture_times(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp)
            (run / "frames").mkdir()
            (run / "frames" / "abcdef0123456789.png").write_bytes(b"png")
            (run / "frames" / "00000001-ffff.png").write_bytes(b"png")
            observation = {"capturedAtUtc": "2026-10-10T11:00:00.500Z", "image": {"sha256": "abcdef0123456789" + "0" * 48}, "screen": {"kind": "game"}}
            menu = {**observation, "capturedAtUtc": "2026-10-10T11:00:01Z", "screen": {"kind": "inventory"}}
            (run / "events.jsonl").write_text("\n".join(json.dumps({"event": {"observation": o}}) for o in (observation, menu)) + "\n")
            call = {"frame": {"file": "frames/00000001-ffff.png"}, "started_at": "2026-10-10T11:00:03+00:00", "frame_age_ask_ms": 250}
            (run / "calls.jsonl").write_text(json.dumps(call) + "\n")
            found = P.captures(run)
            self.assertEqual([c.path.name for c in found], ["abcdef0123456789.png", "00000001-ffff.png"])
            self.assertAlmostEqual(found[1].wall - found[0].wall, 2.25)

    def test_runs_and_sets_from_another_fov_are_not_labelled(self):
        scene = Scene.from_seed("gold", 0)
        with tempfile.TemporaryDirectory() as tmp:
            runs = Path(tmp)
            for name, fov in (("before", None), ("other", S.VERTICAL_FOV + 10)):
                result = {"family": "gold", "seed": 0, "scene_digest": scene.digest} | ({} if fov is None else {"vertical_fov": fov})
                (runs / name).mkdir()
                (runs / name / "result.json").write_text(json.dumps(result))
                (runs / name / "server.jsonl").write_text("")
            items, skipped = P.label_runs(runs, "lamo")
            self.assertEqual((items, skipped["run: captured at another FOV"]), ([], 2))
            (runs / "manifest.json").write_text(json.dumps({"items": []}))
            with self.assertRaises(SystemExit):
                P.relabel(runs)


class Replies(unittest.TestCase):
    questions = [M.AskedQuestion("q", "?", (("yes", "y"), ("no", "n"))), M.AskedQuestion("r", "?", (("a", "a"), ("b", "b")))]

    def test_the_last_json_object_wins_and_unknown_options_are_none(self):
        text = 'thinking {"q": "no"} final: {"q": "yes", "r": "maybe"}'
        self.assertEqual(M.parse_choices(text, self.questions), {"q": "yes", "r": None})

    def test_a_reply_without_json_answers_nothing(self):
        self.assertEqual(M.parse_choices("I cannot tell.", self.questions), {"q": None, "r": None})

    def test_a_claude_call_goes_to_the_endpoint_in_the_environment_with_no_cost(self):
        sent = {}

        def post(url, body, headers, secret):
            sent.update(url=url, headers=headers, secret=secret)
            return {"content": [{"type": "text", "text": '{"q": "yes"}'}], "usage": {"input_tokens": 5, "output_tokens": 2}}

        env = {"ANTHROPIC_BASE_URL": "http://claude.test/", "ANTHROPIC_API_KEY": "test-key"}
        with mock.patch.dict(os.environ, env), mock.patch.object(M, "_post", post):
            reply = M.Claude("haiku", "claude-haiku-5-5", None, 400).ask(b"png", self.questions)
        self.assertEqual(sent["url"], "http://claude.test/v1/messages")
        self.assertEqual((sent["secret"], sent["headers"]["x-api-key"]), ("test-key", "test-key"))
        self.assertEqual((reply.answers["q"], reply.input_tokens, reply.output_tokens, reply.cost_usd), ("yes", 5, 2, None))

    def test_every_question_and_option_reaches_the_prompt(self):
        text = M.text_prompt(P.asked_questions())
        for q in P.QUESTIONS:
            self.assertIn(q.text, text)
            for c in q.choices:
                self.assertIn(f"{c.id}: {c.text}", text)


class Scoring(unittest.TestCase):
    manifest = {"items": [{"id": "a", "family": "lava", "labels": {"hazard_ahead": "within_1"}}, {"id": "b", "family": "wall", "labels": {"hazard_ahead": "none"}}]}

    def test_a_missing_answer_counts_as_wrong(self):
        pairs = P.score(self.manifest, {"a": {"answers": {"hazard_ahead": "within_1"}}, "b": {"answers": {}}}, P.Row("h", "hazard_ahead"))
        self.assertEqual(pairs, [("within_1", "within_1"), ("none", "invalid")])
        self.assertEqual(P.balanced_accuracy(pairs), 0.5)

    def test_a_row_can_merge_labels_and_keep_one_family(self):
        rows = {"a": {"answers": {"hazard_ahead": "within_2"}}, "b": {"answers": {"hazard_ahead": "within_4"}}}
        self.assertEqual(P.score(self.manifest, rows, P.Row("m", "hazard_ahead", merge=P.NEAR_HAZARD)), [("within_2", "within_2"), ("clear", "clear")])
        self.assertEqual(P.score(self.manifest, rows, P.Row("w", "hazard_ahead", frozenset({"wall"}))), [("none", "within_4")])


if __name__ == "__main__":
    unittest.main()
