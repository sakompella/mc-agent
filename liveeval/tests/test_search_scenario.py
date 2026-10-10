import math
import unittest

from liveeval import run as live_eval


class SearchScenario(unittest.TestCase):
    def test_gold_is_behind_the_start_and_out_of_view(self):
        yaw = math.radians(live_eval.START_YAW["search"])
        facing = (-math.sin(yaw), math.cos(yaw))  # Minecraft: yaw 0 faces +z, yaw 90 faces -x
        to_gold = (live_eval.GOLD_CENTER[0] - live_eval.START[0], live_eval.GOLD_CENTER[1] - live_eval.START[2])
        angle = math.degrees(math.acos(sum(f * g for f, g in zip(facing, to_gold)) / math.hypot(*to_gold)))
        self.assertGreater(angle, 110)  # a 16:9 view at the default FOV spans about 50 degrees to each side

    def test_search_is_the_gold_scene_without_lava(self):
        self.assertEqual(live_eval.SCENARIOS["search"], live_eval.SCENARIOS["gold"])


if __name__ == "__main__":
    unittest.main()
