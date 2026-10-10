import math
import unittest

from liveeval.scene import Scene, facing


class SearchScenario(unittest.TestCase):
    def test_gold_is_behind_the_start_and_out_of_view(self):
        scene = Scene.from_seed("search", 0)
        fx, fz = facing(scene.start.yaw)
        gx, gz = scene.target[0] - scene.start.x, scene.target[1] - scene.start.z
        angle = math.degrees(math.acos((fx * gx + fz * gz) / math.hypot(gx, gz)))
        self.assertGreater(angle, 110)  # a 16:9 view at the default FOV spans about 50 degrees to each side

    def test_search_is_the_gold_scene_without_lava(self):
        self.assertEqual(Scene.from_seed("search", 0).commands(), Scene.from_seed("gold", 0).commands())


if __name__ == "__main__":
    unittest.main()
