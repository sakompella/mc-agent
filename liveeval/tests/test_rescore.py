import contextlib
import io
import json
import math
import tempfile
import unittest
from pathlib import Path

from liveeval.rescore import EYE_HEIGHT, main, TOUCH_RANGE, eye_to_box, gold_box, radius_rule, touch_rule
from liveeval.scene import Scene


class Rescore(unittest.TestCase):
    def test_a_wider_radius_reaches_every_tick_a_narrower_one_reaches(self):
        scene = Scene.from_seed("gold", 0)
        gx, gz = scene.target
        ticks = [{"x": gx + dx / 4, "y": scene.ground_y, "z": gz + dz / 4} for dx in range(-24, 25) for dz in range(-24, 25)]
        for narrow, wide in [(2.5, 3.0), (3.0, 3.5)]:
            self.assertLessEqual({i for i, t in enumerate(ticks) if radius_rule(scene, narrow)(t)}, {i for i, t in enumerate(ticks) if radius_rule(scene, wide)(t)})

    def test_the_gold_box_sits_on_the_step_in_step_beside(self):
        flat, step = Scene.from_seed("gold", 0), Scene.from_seed("step_beside", 1)
        self.assertEqual(gold_box(flat)[1], flat.ground_y)
        self.assertEqual(gold_box(step)[1], step.ground_y + 1)

    def test_touch_is_the_eye_distance_to_the_nearest_point_of_the_gold(self):
        scene = Scene.from_seed("gold", 0)
        x0, y0, z0, x1, _, _ = gold_box(scene)
        beside = {"x": x1 + 4.0, "y": y0, "z": (z0 + z0 + 2) / 2}
        self.assertAlmostEqual(eye_to_box(beside, gold_box(scene)), math.hypot(4.0, EYE_HEIGHT - 1))
        self.assertTrue(touch_rule(scene)(beside))
        self.assertFalse(touch_rule(scene)({**beside, "x": x1 + TOUCH_RANGE + 0.1}))

    def test_a_finished_run_with_a_rate_limited_call_is_listed_and_left_out(self):
        row = {"status": "ok", "arm": "a", "layout": "gold:0", "pass": 1, "run_dir": "/nowhere", "result": {"rate_limited_calls": 2}}
        with tempfile.TemporaryDirectory() as tmp:
            results = Path(tmp) / "r.jsonl"
            results.write_text(json.dumps(row) + "\n")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                main([str(results)])
        self.assertEqual([json.loads(line)["left_out"] for line in out.getvalue().splitlines()], ["rate_limited"])

    def test_invalid_outcomes_and_unresumed_waits_are_left_out(self):
        for invalid in ({"agent_outcome": "rate-limited"}, {"unresumed_wait": True}):
            with self.subTest(invalid=invalid), tempfile.TemporaryDirectory() as tmp:
                row = {"status": "ok", "arm": "a", "layout": "gold:0", "pass": 1, "run_dir": "/nowhere", "result": invalid}
                results = Path(tmp) / "results.jsonl"
                results.write_text(json.dumps(row) + "\n")
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    main([str(results)])
                self.assertEqual([json.loads(line)["left_out"] for line in out.getvalue().splitlines()], ["rate_limited"])

    def test_cli_scores_only_the_saved_sets_player_and_keeps_inputs_unchanged(self):
        scene = Scene.from_seed("gold", 0)
        gx, gz = scene.target
        for player in ("lamo", "lamo_b"):
            with self.subTest(player=player), tempfile.TemporaryDirectory() as tmp:
                directory = Path(tmp)
                ticks = [
                    {"type": "tick", "player": "bystander", "ms": 1001000, "x": gx, "y": scene.ground_y, "z": gz},
                    {"type": "tick", "player": player, "ms": 1002000, "x": gx + 3, "y": scene.ground_y, "z": gz},
                ]
                (directory / "server.jsonl").write_text("\n".join(map(json.dumps, ticks)))
                (directory / "positions.jsonl").write_text(json.dumps({"started_wall": 1000}))
                (directory / "events.jsonl").write_text("")
                result = {"server": {"status": "ok", "clock_offset_s": 0, "clock_rtt_ms": 0}, "agent_outcome": "time"}
                if player != "lamo":
                    result["set"] = player
                row = {"status": "ok", "arm": "a", "run_id": f"20261024-{player}-gold-0-a", "family": "gold", "seed": 0, "scene_digest": scene.digest, "run_dir": tmp, "result": result}
                results = directory / "results.jsonl"
                results.write_text(json.dumps(row) + "\n")
                before = {p.name: p.read_bytes() for p in directory.iterdir()}
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    main([str(results), "--radii", "2.5", "3.5"])
                scores = {r["rule"]: r for r in map(json.loads, out.getvalue().splitlines())}
                self.assertEqual(scores["r2.5"]["reached"], 0)
                self.assertEqual(scores["r3.5"]["reached"], 1)
                self.assertEqual(scores["touch"]["reached"], 1)
                self.assertEqual(scores["r3.5"]["missed"], 1)
                self.assertEqual(before, {p.name: p.read_bytes() for p in directory.iterdir()})
