"""The frozen export is the data the Python evaluator actually plays."""

import json
import subprocess
import sys
import unittest
from dataclasses import asdict
from pathlib import Path

from liveeval import bench_tasks
from liveeval.python_draws import draw
from liveeval.scene import FAMILIES, Scene


class PythonDrawsTests(unittest.TestCase):
    def test_bench_draws_export_the_evaluators_data(self):
        for name, task in bench_tasks.TASKS.items():
            for seed in (0, 7, -1):
                with self.subTest(name=name, seed=seed):
                    exported = json.loads(json.dumps(draw(name, seed)))
                    expected = task.drawn(seed)
                    self.assertEqual(exported["objective"], expected.objective)
                    self.assertEqual(exported["drawn"], expected.drawn)
                    self.assertEqual(exported["revision"], task.revision)
                    self.assertEqual(exported["bots"], json.loads(json.dumps([asdict(bot) for bot in expected.bots])))
                    self.assertEqual(exported["setup"], [
                        {"kind": "command", "command": item} if isinstance(item, str) else {"kind": "place", **asdict(item)}
                        for item in expected.setup
                    ])
                    verifier = expected.verifier(lambda: [])
                    self.assertEqual(exported["verifier"]["kind"], type(verifier).__name__)
                    for field, value in exported["verifier"].items():
                        if field != "kind":
                            self.assertEqual(value, json.loads(json.dumps(getattr(verifier, field))))

    def test_scene_export_preserves_blocks_pose_and_digest(self):
        for name in FAMILIES:
            for seed in (0, 7):
                with self.subTest(name=name, seed=seed):
                    scene = Scene.from_seed(name, seed)
                    exported = draw(name, seed)
                    self.assertEqual(exported["blocks"], asdict(scene)["blocks"])
                    self.assertEqual(exported["start"], asdict(scene.start))
                    self.assertEqual(exported["objective"], scene.objective)
                    self.assertEqual(exported["commands"], scene.commands())
                    self.assertEqual(exported["digest"], scene.digest)

    def test_script_can_run_outside_checkout(self):
        script = Path(__file__).resolve().parents[1] / "python_draws.py"
        result = subprocess.run([sys.executable, str(script), "T8", "7"], cwd=script.parents[2], capture_output=True, text=True, check=True, timeout=30)
        self.assertEqual(json.loads(result.stdout), json.loads(json.dumps(draw("T8", 7))))
