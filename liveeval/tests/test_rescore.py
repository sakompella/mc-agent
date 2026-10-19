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
