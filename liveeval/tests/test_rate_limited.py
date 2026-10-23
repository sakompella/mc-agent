import json
import sys
import unittest
from unittest import mock

from liveeval import early_game, run


def results(*rate_limited_calls: int) -> mock.Mock:
    """A fake runner whose runs return these counts of rate-limited calls in turn."""
    return mock.Mock(side_effect=[{"run_dir": f"logs/runs/{i}", "rate_limited_calls": n, "agent_outcome": "time"} for i, n in enumerate(rate_limited_calls)])


class RetryRateLimited(unittest.TestCase):
    def test_a_rate_limited_run_is_run_again_after_a_wait_that_doubles_up_to_15_minutes_until_one_is_clean(self):
        runner, waits = results(2, 1, 4, 1, 0), []
        result = run.retry_rate_limited(runner, 5, sleep=waits.append, log=lambda _: None)
        self.assertEqual((result["run_dir"], waits), ("logs/runs/4", [120, 240, 480, 900]))

    def test_at_most_n_reruns_and_the_last_result_is_returned_rate_limited(self):
        runner, waits = results(1, 1, 1), []
        result = run.retry_rate_limited(runner, 1, sleep=waits.append, log=lambda _: None)
        self.assertEqual((runner.call_count, waits, run.result_status(result)), (2, [120], "rate-limited"))

    def test_without_the_flag_a_rate_limited_run_is_reported_and_not_run_again(self):
        runner, waits = results(1, 0), []
        self.assertEqual(run.retry_rate_limited(runner, 0, sleep=waits.append, log=lambda _: None)["rate_limited_calls"], 1)
        self.assertEqual((runner.call_count, waits), (1, []))

    def test_an_agent_that_ended_the_run_as_rate_limited_is_run_again(self):
        runner = mock.Mock(side_effect=[{"run_dir": "a", "rate_limited_calls": 0, "agent_outcome": "rate-limited"}, {"run_dir": "b", "rate_limited_calls": 0, "agent_outcome": "time"}])
        self.assertEqual(run.retry_rate_limited(runner, 3, sleep=lambda _: None, log=lambda _: None)["run_dir"], "b")


class CommandLine(unittest.TestCase):
    def main(self, *argv: str, **patched) -> list[str]:
        printed: list[str] = []
        with mock.patch.object(sys, "argv", ["liveeval", *argv]), mock.patch.object(run, "RATE_LIMIT_WAIT_S", (0, 0)), mock.patch("builtins.print", side_effect=lambda text, **_: printed.append(text)):
            with mock.patch.multiple(run, **patched) if "run_scene" in patched else mock.patch.object(early_game, "run_task", patched["run_task"]):
                run.main()
        return printed

    def test_the_scene_runner_runs_a_rate_limited_run_again_with_the_flag(self):
        runner = results(1, 0)
        printed = self.main("gold", "--retry-rate-limited", "2", run_scene=runner)
        self.assertEqual((runner.call_count, json.loads(printed[-1])["run_dir"]), (2, "logs/runs/1"))

    def test_an_early_game_task_runs_a_rate_limited_run_again_with_the_flag_and_not_without(self):
        runner = results(1, 0)
        printed = self.main("early_game:1", "--task", "table", "--retry-rate-limited", "1", run_task=runner)
        self.assertEqual((runner.call_count, json.loads(printed[-1])["rate_limited_calls"]), (2, 0))
        runner = results(1, 0)
        self.main("early_game:1", "--task", "table", run_task=runner)
        self.assertEqual(runner.call_count, 1)


if __name__ == "__main__":
    unittest.main()
