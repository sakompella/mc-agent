import contextlib
import io
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest import mock

from liveeval import programming_agent, run, run_record
from liveeval.early_game import Human
from liveeval.tests.fake_bridge import FakeBridge
from liveeval.tests.test_early_game import HUMAN, PROGRAMMING_AGENT, TABLE_RUN, Sandbox


class WrittenBesideTheResult(Sandbox):
    def setUp(self):
        super().setUp()
        token = self.root / "bridge-token"
        token.write_text("test-token")
        bridge = FakeBridge([(200, 1), (200, 2)])
        self.addCleanup(bridge.close)
        setting = mock.patch.object(run, "SET", replace(run.SET, bridge_url=bridge.url, bridge_token_file=token))
        frame = mock.patch.object(programming_agent.urllib.request, "urlopen")
        setting.start()
        frame.start().return_value.__enter__.return_value.headers = {"X-Source-Width": "1280", "X-Source-Height": "720"}
        self.addCleanup(setting.stop)
        self.addCleanup(frame.stop)

    def record(self, result) -> dict:
        return json.loads((Path(result["run_dir"]) / "run.json").read_text())

    def test_a_human_run_records_the_task_the_score_and_no_agent_version_and_leaves_result_json_as_it_was(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        record = self.record(result)
        self.assertEqual(json.loads((Path(result["run_dir"]) / "result.json").read_text()), result)
        self.assertEqual(record["schema_version"], 1)
        self.assertEqual((record["task"]["id"], record["task"]["objective"], record["task"]["cap_s"]), ("early_game-1/table", "Make a crafting table.", 600))
        self.assertEqual((record["agent"]["name"], record["agent"]["version"], record["usage"]), ("human", None, None))
        self.assertEqual(record["verifier"]["rewards"], {"done": 1.0})
        self.assertEqual((record["verifier"]["time_to_done_s"], record["verifier"]["milestones"]), (result["time_to_done_s"], result["milestones"]))
        self.assertEqual((record["trial"]["run_id"], record["trial"]["player"], record["validity"]["status"]), (result["run_id"], HUMAN, "ok"))
        self.assertLessEqual(record["trial"]["started_at"], record["trial"]["ended_at"])
        self.assertEqual(record["files"], {"result": "result.json"})

    def test_an_agent_run_records_the_code_models_frame_and_tokens_it_ran_with_and_points_at_its_records(self):
        script = self.root / "programming_agent.py"
        script.write_text(PROGRAMMING_AGENT)
        agent = programming_agent.ProgrammingAgent("programming", ("--disable-tool", "say"), (sys.executable, str(script)), self.root / "agent-runs")
        result, _ = self.play("table", agent, TABLE_RUN, real_pause=0.05)
        record, run_dir = self.record(result), Path(result["run_dir"])
        self.assertEqual(record["agent"]["version"], "0445f10dbf58-dirty-9f2c41aa")
        self.assertEqual((record["agent"]["models"], record["agent"]["frame_size"], record["agent"]["args"]), ({"main": "claude/claude-opus-5-5"}, "1280x720", ["--disable-tool", "say"]))
        self.assertEqual(record["usage"]["tokens"], {"input": 902, "output": 143, "cache_read": 2134, "cache_write": 0})
        self.assertEqual(record["usage"]["mind_turns"], result["mind_turns"])
        self.assertTrue(all((run_dir / path).exists() for path in record["files"].values()))
        self.assertEqual((run_dir / record["files"]["trace"]).resolve(), (self.root / "agent-runs" / result["run_id"] / "control" / "trace.jsonl").resolve())
        self.assertEqual(record["files"]["client_frames"], "client-frames/index.jsonl")
        self.assertLessEqual({"result.json", "ai-config.json", "agent.stderr.log", "client-frames"}, set(record["evaluator_files"]))


def record(run_id: str, version: str, started_at: str, done_s: float | None = None, status: str = "ok", cap_s: float = 300, task: str = "early_game-3/pickaxe") -> dict:
    return {
        "schema_version": 1,
        "task": {"id": task, "version": run_record.task_version("bb7e0ff966ff", "Make a stone pickaxe.", cap_s), "scene_digest": "bb7e0ff966ff", "objective": "Make a stone pickaxe.", "cap_s": cap_s},
        "agent": {"name": "programming", "label": "programming", "version": version, "commit": None, "dirty": False, "diff_sha256": None, "models": {"main": "claude/claude-opus-5-5"}, "frame_size": "854x480", "switches": {"heightGrid": False}, "args": []},
        "trial": {"run_id": run_id, "set": "lamo", "host": "hp", "player": "lamo", "started_at": started_at, "ended_at": started_at},
        "verifier": {"rewards": {"done": float(done_s is not None)}, "end": "done" if done_s else "time", "done": done_s is not None, "time_to_done_s": done_s, "run_s": done_s or cap_s, "milestones": {}, "deaths": 0, "left_region": False},
        "validity": {"status": status, "paused_s": 0, "unresumed_wait": False, "rate_limited_calls": int(status != "ok"), "agent_outcome": "stopped"},
        "usage": None,
        "files": {"result": "result.json"},
        "evaluator_files": ["result.json"],
    }


class History(unittest.TestCase):
    def runs(self, *records: dict) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        for each in records:
            (Path(directory.name) / each["trial"]["run_id"]).mkdir()
            (Path(directory.name) / each["trial"]["run_id"] / "run.json").write_text(json.dumps(each))
        return Path(directory.name)

    def history(self, *argv: str) -> list[list[str]]:
        with contextlib.redirect_stdout(io.StringIO()) as output:
            run_record.main(list(argv))
        return [line.split("  ") for line in output.getvalue().splitlines()]

    def test_runs_of_a_task_are_grouped_by_task_and_agent_version_in_the_order_they_first_ran_and_rated_on_valid_runs(self):
        runs = self.runs(
            record("b1", "bbbbbbbbbbbb", "2026-10-25T09:00:00.000Z", done_s=200),
            record("a1", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z", done_s=280),
            record("a2", "aaaaaaaaaaaa", "2026-10-24T10:00:00.000Z"),
            record("a3", "aaaaaaaaaaaa", "2026-10-24T11:00:00.000Z", status="rate-limited"),
            record("b2", "bbbbbbbbbbbb", "2026-10-25T10:00:00.000Z", done_s=150),
            record("b3", "bbbbbbbbbbbb", "2026-10-25T11:00:00.000Z", done_s=400, cap_s=1800),
            record("t1", "bbbbbbbbbbbb", "2026-10-25T12:00:00.000Z", done_s=90, task="early_game-3/table"),
        )
        rows = [[cell.strip() for cell in row if cell.strip()] for row in self.history("early_game-3/pickaxe", "--runs", str(runs))]
        self.assertEqual(rows[0][:10], ["task", "cap_s", "agent", "settings", "runs", "valid", "done", "rate", "median_s", "best_s"])
        self.assertEqual([row[1:3] + row[4:10] for row in rows[1:]], [
            ["300", "aaaaaaaaaaaa", "3", "2", "1", "50%", "280", "280"],
            ["300", "bbbbbbbbbbbb", "2", "2", "2", "100%", "175", "150"],
            ["1800", "bbbbbbbbbbbb", "1", "1", "1", "100%", "400", "400"],
        ])
        self.assertEqual(self.history("--runs", str(runs)), [["early_game-3/pickaxe", "6"], ["early_game-3/table", "1"]])

    def test_a_record_of_a_schema_version_it_does_not_know_is_refused(self):
        runs = self.runs({**record("x", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z"), "schema_version": 2})
        with self.assertRaisesRegex(ValueError, "schema_version 2"):
            self.history("early_game-3/pickaxe", "--runs", str(runs))
