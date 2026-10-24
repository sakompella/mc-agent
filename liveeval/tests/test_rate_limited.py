import json
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

from liveeval import compare, early_game, run
from liveeval.tests.test_compare import ARMS, SUITE, result

# Answers `--preflight` with the exit codes in the file named by its first argument, one per call, then 0; records each argv.
PREFLIGHT_AGENT = textwrap.dedent(
    """
    import json, sys
    script = sys.argv[1]
    codes = json.load(open(script))
    open(script + ".argv", "a").write(json.dumps(sys.argv[2:]) + "\\n")
    json.dump(codes[1:], open(script, "w"))
    sys.exit(codes[0] if codes else 0)
    """
)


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


class Preflight(unittest.TestCase):
    def preflight(self, codes: list[int], waits: list[float]) -> list[list[str]]:
        """Runs `wait_for_models` against an agent answering with `codes`, and returns the argv of each preflight."""
        with tempfile.TemporaryDirectory() as d:
            agent, script = Path(d) / "agent.py", Path(d) / "codes.json"
            agent.write_text(PREFLIGHT_AGENT)
            script.write_text(json.dumps(codes))
            try:
                run.wait_for_models([sys.executable, str(agent), str(script)], ["--mode", "cruise"], sleep=waits.append, log=lambda _: None)
            finally:
                argvs = [json.loads(line) for line in Path(f"{script}.argv").read_text().splitlines()]
        return argvs

    def test_a_rate_limited_model_is_waited_for_before_the_run_with_the_compare_waits(self):
        waits: list[float] = []
        argvs = self.preflight([75, 75, 0], waits)
        self.assertEqual((waits, argvs), ([120, 240], [["--preflight", "--mode", "cruise"]] * 3))

    def test_an_hour_of_rate_limits_before_the_run_stops_it(self):
        waits: list[float] = []
        with self.assertRaisesRegex(run.RateLimited, "before the run"):
            self.preflight([75] * 20, waits)
        self.assertEqual(waits, [120, 240, 480, 900, 900, 900])

    def test_a_preflight_that_fails_otherwise_is_a_failed_run(self):
        with self.assertRaisesRegex(run.RunFailed, "preflight exit 1"):
            self.preflight([1], [])

    def test_compare_asks_each_arm_before_each_attempt(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"):
            asked: list[str] = []
            runner = mock.Mock(side_effect=lambda *a, **k: result())
            compare.execute(SUITE, ARMS, 1, Path(d) / "r.jsonl", runner=runner, wait=lambda s: None, log=lambda t: None, preflight=lambda arm: asked.append(arm.label))
            self.assertEqual(len(asked), runner.call_count)
            self.assertEqual(sorted(set(asked)), sorted(ARMS))


class CommandLine(unittest.TestCase):
    def main(self, *argv: str, **patched) -> list[str]:
        printed: list[str] = []
        self.preflight = mock.Mock()
        with mock.patch.object(sys, "argv", ["liveeval", *argv]), mock.patch.object(run, "RATE_LIMIT_WAIT_S", (0, 0)), mock.patch.object(run, "wait_for_models", self.preflight), mock.patch("builtins.print", side_effect=lambda text, **_: printed.append(text)):
            with mock.patch.multiple(run, **patched) if "run_scene" in patched else mock.patch.object(early_game, "run_task", patched["run_task"]):
                run.main()
        return printed

    def test_the_scene_runner_runs_a_rate_limited_run_again_with_the_flag(self):
        runner = results(1, 0)
        printed = self.main("gold", "--retry-rate-limited", "2", "--agent-args", "--mode cruise", run_scene=runner)
        self.assertEqual((runner.call_count, json.loads(printed[-1])["run_dir"]), (2, "logs/runs/1"))
        self.assertEqual([call.args for call in self.preflight.call_args_list], [(run.DEFAULT_AGENT_CMD, ["--mode", "cruise"])] * 2, "the models are asked before each run")

    def test_an_early_game_run_sends_no_preflight(self):
        for contestant in ((), ("--human", "human_a")):
            self.main("early_game:1", "--task", "table", *contestant, run_task=results(0))
            self.preflight.assert_not_called()

    def test_an_early_game_task_runs_a_rate_limited_run_again_with_the_flag_and_not_without(self):
        runner = results(1, 0)
        printed = self.main("early_game:1", "--task", "table", "--retry-rate-limited", "1", run_task=runner)
        self.assertEqual((runner.call_count, json.loads(printed[-1])["rate_limited_calls"]), (2, 0))
        runner = results(1, 0)
        self.main("early_game:1", "--task", "table", run_task=runner)
        self.assertEqual(runner.call_count, 1)


if __name__ == "__main__":
    unittest.main()
