import argparse
import json
import math
import random
import unittest
from pathlib import Path
from unittest import mock

from liveeval import early_game, reach, run
from liveeval.early_game import Human
from liveeval.reach import ReachTask
from liveeval.scene import Scene
from liveeval.tests.test_early_game import HUMAN, FakeClock, FakeWorld, Sandbox, at, walk_to

SCENE = Scene.from_seed("cliff_ledge", 0)
START = (SCENE.start.x, float(SCENE.ground_y), SCENE.start.z)
GROUND, PIT, LEDGE = float(SCENE.ground_y), float(SCENE.ground_y - 2), float(SCENE.ground_y - 1)
GOLD_X, GOLD_Z = SCENE.target


def toward_gold(blocks: float, y: float = GROUND) -> tuple[float, float, float]:
    """A point `blocks` from the start along the straight line to the gold."""
    x, _, z = START
    length = math.dist((x, z), (GOLD_X, GOLD_Z))
    return x + (GOLD_X - x) * blocks / length, y, z + (GOLD_Z - z) * blocks / length


START_DISTANCE = math.dist((START[0], START[2]), (GOLD_X, GOLD_Z))


class ReachRun(Sandbox):
    def reach(self, events, task: ReachTask = ReachTask(), seconds: float | None = None) -> dict:
        clock = FakeClock()
        world = FakeWorld(clock, [at(0, walk_to(*START)), *events])
        with mock.patch.object(run, "Rcon", lambda: world):
            return early_game.run_task(SCENE, task, Human(HUMAN), seconds, clock=clock.now, sleep=clock.sleep)

    def test_a_player_who_stays_by_the_gold_for_a_second_is_done_at_the_first_sample_there(self):
        result = self.reach([at(10.1, walk_to(GOLD_X + 1.5, GROUND, GOLD_Z))])
        self.assertEqual((result["end"], result["done"], result["time_to_done_s"], result["milestones"]), ("done", True, 10.2, {}))
        self.assertGreaterEqual(result["run_s"], 11.2)
        self.assertEqual(result["reach"], {"start_distance": round(START_DISTANCE, 1), "min_distance": 1.5, "final_distance": 1.5, "last_progress_s": 10.2, "falls": 0, "stall_s": reach.STALL_S})
        self.assertRegex(result["run_id"], r"-cliff_ledge-0-reach-human$")
        description = json.loads((Path(result["run_dir"]) / "run.json").read_text())["description"]
        self.assertEqual(description["verifier"], ReachTask().verifier)

    def test_passing_by_the_gold_or_standing_near_it_below_the_ground_is_not_arriving(self):
        result = self.reach([at(3, walk_to(GOLD_X, GROUND, GOLD_Z)), at(3.5, walk_to(*START)), at(6, walk_to(GOLD_X, PIT, GOLD_Z))], seconds=10)
        self.assertEqual((result["end"], result["done"], result["time_to_done_s"]), ("time", False, None))
        self.assertEqual(result["reach"]["min_distance"], 0.0)

    def test_a_run_with_no_progress_for_the_stall_bound_ends_as_stalled(self):
        result = self.reach([], ReachTask(stall_s=5))
        self.assertEqual((result["end"], result["done"], result["reach"]["last_progress_s"]), ("stalled", False, 0.0))
        self.assertAlmostEqual(result["run_s"], 5.0, delta=0.25)

    def test_only_getting_half_a_block_nearer_than_the_last_progress_puts_off_the_stall(self):
        result = self.reach([at(3, walk_to(*toward_gold(0.4))), at(4, walk_to(*toward_gold(0.9))), at(6, walk_to(*toward_gold(0.6)))], ReachTask(stall_s=5))
        self.assertEqual((result["end"], result["reach"]["last_progress_s"]), ("stalled", 4.0))
        self.assertAlmostEqual(result["run_s"], 9.0, delta=0.25)
        self.assertEqual(result["reach"]["min_distance"], round(START_DISTANCE - 0.9, 1))

    def test_a_fall_into_the_pit_is_one_fall_however_often_the_player_jumps_in_it_until_back_on_the_ground(self):
        pit = (GOLD_X, PIT, 105.5)
        events = [at(2, walk_to(*pit)), at(3, walk_to(GOLD_X, PIT + 1.2, 105.5)), at(4, walk_to(*pit)), at(5, walk_to(GOLD_X, LEDGE, 103.5)), at(6, walk_to(GOLD_X, GROUND, 102.5)), at(7, walk_to(*pit))]
        result = self.reach(events, seconds=9)
        self.assertEqual(result["reach"]["falls"], 2)


class ReachScoring(unittest.TestCase):
    def test_over_random_walks_a_stall_comes_only_after_the_bound_and_done_only_after_a_held_arrival(self):
        for seed in range(200):
            rng = random.Random(seed)
            score = reach.Reach(SCENE, ReachTask(stall_s=rng.choice((1.0, 3.0, 10.0))))
            samples, end, t = [], None, 0.0
            while end is None and t < 60:
                x, y, z = rng.choice((START, (GOLD_X + rng.uniform(-3, 3), rng.choice((GROUND, GROUND + 1, PIT)), GOLD_Z + rng.uniform(-3, 3)), toward_gold(rng.uniform(0, 12), rng.choice((GROUND, LEDGE, PIT)))))
                score.poll(None, HUMAN, t, (x, y, z))
                samples.append((t, math.dist((x, z), (GOLD_X, GOLD_Z)) <= reach.REACHED_WITHIN and y >= GROUND - 0.5))
                end, t = score.end(t), round(t + 0.2, 1)
            fields = score.fields()
            with self.subTest(seed=seed):
                self.assertLessEqual(fields["reach"]["min_distance"], min(fields["reach"]["start_distance"], fields["reach"]["final_distance"]))
                if end == "stalled":
                    self.assertGreaterEqual(samples[-1][0] - fields["reach"]["last_progress_s"], score.task.stall_s)
                if end == "done":
                    held = [ok for moment, ok in samples if fields["time_to_done_s"] <= moment <= fields["time_to_done_s"] + reach.ARRIVAL_HOLD_S]
                    self.assertTrue(all(held) and len(held) > reach.ARRIVAL_HOLD_S / reach.POLL_S, seed)
                self.assertEqual(fields["done"], end == "done")


class ReachCommandLine(unittest.TestCase):
    def args(self, **given) -> argparse.Namespace:
        defaults = {"task": "reach", "seconds": None, "human": None, "label": None, "agent_args": "", "stall_seconds": None, "message_at": [], "kill_at": None}
        return argparse.Namespace(**{**defaults, **given})

    def run_cli(self, scene: Scene, **given):
        with mock.patch.object(early_game, "run_task", return_value={}) as run_task:
            early_game.run_cli(scene, self.args(**given))
        return run_task.call_args

    def test_a_cliff_ledge_scene_is_played_with_the_reach_task_and_its_stall_bound(self):
        self.assertEqual(self.run_cli(SCENE).args[1], ReachTask())
        self.assertEqual(self.run_cli(SCENE, stall_seconds=20.0).args[1], ReachTask(stall_s=20.0))
        self.assertEqual(run.parse_scene("cliff_ledge:2"), Scene.from_seed("cliff_ledge", 2))

    def test_reach_is_refused_where_it_does_not_fit(self):
        early = Scene.from_seed("early_game", 1)
        for scene, given in ((SCENE, {"task": "table"}), (early, {"task": "reach"}), (early, {"task": "table", "stall_seconds": 20.0})):
            with self.assertRaises(SystemExit, msg=str(given)):
                self.run_cli(scene, **given)
        with self.assertRaises(SystemExit):
            run.parse_scene("gold:0")


if __name__ == "__main__":
    unittest.main()
