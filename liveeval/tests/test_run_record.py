import contextlib
import io
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import cast
from unittest import mock

from liveeval import programming_agent, run, run_record
from liveeval.early_game import Human
from liveeval.tests.fake_bridge import FakeBridge
from liveeval.tests.test_early_game import HUMAN, PROGRAMMING_AGENT, TABLE_RUN, Sandbox

COMMIT = "0445f10dbf580def86dd3a8311d551b6ca370688"


class Written(Sandbox):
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

    def agent(self, *flags: str, command: tuple[str, ...] | None = None) -> programming_agent.ProgrammingAgent:
        script = self.root / "programming_agent.py"
        script.write_text(PROGRAMMING_AGENT)
        return programming_agent.ProgrammingAgent("programming", flags, command or (sys.executable, str(script)), self.root / "agent-runs")

    def files(self, run_id: str) -> tuple[dict, dict | None]:
        run_dir = run.RUNS_DIR / run_id
        result = run_dir / "result.json"
        return json.loads((run_dir / "run.json").read_text()), json.loads(result.read_text()) if result.exists() else None

    def test_result_json_is_the_projection_of_run_json_for_a_human_and_an_agent(self):
        for name, contestant in (("human", Human(HUMAN)), ("agent", self.agent("--disable-tool", "say"))):
            with self.subTest(name):
                returned, _ = self.play("table", contestant, TABLE_RUN, real_pause=0.05, run_id=name)
                record, result = self.files(name)
                self.assertEqual(result, returned)
                self.assertEqual(run_record.result(cast(run_record.Scored, run_record.load(run.RUNS_DIR / name / "run.json"))), result)
                self.assertEqual((record["outcome"], record["backfilled"], record["verifier"]["rewards"]), ("scored", False, {"done": 1.0}))
                self.assertIn("result.json", record["evaluator_files"])

    def test_an_agent_run_records_the_code_models_frame_and_tokens_it_ran_with_and_points_at_its_records(self):
        result, _ = self.play("table", self.agent("--disable-tool", "say"), TABLE_RUN, real_pause=0.05)
        record, _ = self.files(result["run_id"])
        run_dir = Path(result["run_dir"])
        self.assertEqual(record["agent"]["version"], f"{COMMIT[:12]}-dirty-9f2c41aa")
        self.assertEqual((record["agent"]["models"], record["agent"]["source_frame_size"], record["agent"]["args"]), ({"main": "claude/claude-opus-5-5"}, {"width": 1280, "height": 720}, ["--disable-tool", "say"]))
        self.assertEqual(record["usage"]["tokens"], {"input": 902, "output": 143, "cache_read": 2134, "cache_write": 0})
        self.assertTrue(all((run_dir / path).exists() for path in record["files"].values()))
        self.assertEqual((run_dir / record["files"]["trace"]).resolve(), (self.root / "agent-runs" / result["run_id"] / "control" / "trace.jsonl").resolve())

    def test_an_attempt_that_fails_leaves_a_failed_record_and_no_result(self):
        attempts = (
            ("reported-failure", self.agent("--fails"), "bridge did not answer", f"{COMMIT[:12]}-dirty-9f2c41aa"),
            ("no-records", self.agent(command=(sys.executable, "-c", "print('no bridge')")), "no run records", None),
            ("not-started", self.agent(command=("/no/such/agent",)), "did not start", None),
        )
        for run_id, agent, message, version in attempts:
            with self.subTest(run_id), self.assertRaisesRegex(run.RunFailed, message):
                self.play("table", agent, TABLE_RUN, real_pause=0.05, run_id=run_id)
            record, result = self.files(run_id)
            self.assertIsNone(result)
            self.assertEqual((record["outcome"], record["failure"]["type"], record["agent"]["version"]), ("failed", "RunFailed", version))
            self.assertIn(message, record["failure"]["message"])
            self.assertEqual(record["task"]["id"], "early_game-1/table")
        rows = table("early_game-1/table", "--runs", str(run.RUNS_DIR))
        self.assertEqual([(row[2], row[4], row[5], row[6]) for row in rows[1:]], [(f"{COMMIT[:12]}-dirty-9f2c41aa", "1", "1", "0"), ("unknown", "1", "1", "0"), ("unknown", "1", "1", "0")])


def record(run_id: str, version: str | None, started_at: str, done_s: float | None = None, status: str = "ok", cap_s: float = 300, task: str = "pickaxe", **agent) -> dict:
    return {
        "schema_version": 1,
        "backfilled": False,
        "outcome": "scored",
        "task": run_record.task_record({"scenario": "early_game-3", "family": "early_game", "seed": 3, "scene_digest": "bb7e0ff966ff"}, task, "Make a stone pickaxe.", cap_s),
        "agent": run_record.agent_record("programming", "programming", [], [], {"width": 854, "height": 480}, None) | {"version": version, "models": {"main": "claude/claude-opus-5-5"}, "switches": {"heightGrid": False}} | agent,
        "trial": {"run_id": run_id, "set": "lamo", "host": "hp", "player": "lamo", "run_dir": "/runs/" + run_id, "started_at": started_at, "ended_at": started_at},
        "verifier": {"rewards": {"done": float(done_s is not None)}, "end": "done" if done_s else "time", "done": done_s is not None, "time_to_done_s": done_s, "run_s": done_s or cap_s, "milestones": {}, "deaths": 0, "region": [0, 0, 0, 1, 1, 1], "left_region": False, "left_region_s": None},
        "validity": {"status": status, "paused_s": 0, "unresumed_wait": False, "rate_limited_calls": int(status != "ok"), "agent_outcome": "stopped"},
        "usage": None,
        "recordings": {"server": None, "client_frames": None},
        "files": {"result": "result.json"},
        "evaluator_files": ["result.json"],
    }


def table(*argv: str) -> list[list[str]]:
    """What `python -m liveeval history` prints, as cells."""
    with contextlib.redirect_stdout(io.StringIO()) as output:
        run_record.main(list(argv))
    return [[cell.strip() for cell in line.split("  ") if cell.strip()] for line in output.getvalue().splitlines()]


class History(unittest.TestCase):
    def runs(self, *records: dict) -> Path:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        for each in records:
            (Path(directory.name) / each["trial"]["run_id"]).mkdir()
            (Path(directory.name) / each["trial"]["run_id"] / "run.json").write_text(json.dumps(each))
        return Path(directory.name)

    def test_runs_of_a_task_are_grouped_by_task_and_agent_version_in_the_order_they_first_ran_and_rated_on_valid_runs(self):
        runs = self.runs(
            record("b1", "bbbbbbbbbbbb", "2026-10-25T09:00:00.000Z", done_s=200),
            record("a1", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z", done_s=280),
            record("a2", "aaaaaaaaaaaa", "2026-10-24T10:00:00.000Z"),
            record("a3", "aaaaaaaaaaaa", "2026-10-24T11:00:00.000Z", status="rate-limited"),
            record("b2", "bbbbbbbbbbbb", "2026-10-25T10:00:00.000Z", done_s=150),
            record("b3", "bbbbbbbbbbbb", "2026-10-25T11:00:00.000Z", done_s=400, cap_s=1800),
            record("t1", "bbbbbbbbbbbb", "2026-10-25T12:00:00.000Z", done_s=90, task="table"),
        )
        rows = table("early_game-3/pickaxe", "--runs", str(runs))
        self.assertEqual(rows[0][:11], ["task", "cap_s", "agent", "settings", "runs", "failed", "valid", "done", "rate", "median_s", "best_s"])
        self.assertEqual([row[1:3] + row[4:11] for row in rows[1:]], [
            ["300", "aaaaaaaaaaaa", "3", "0", "2", "1", "50%", "280", "280"],
            ["300", "bbbbbbbbbbbb", "2", "0", "2", "2", "100%", "175", "150"],
            ["1800", "bbbbbbbbbbbb", "1", "0", "1", "1", "100%", "400", "400"],
        ])
        self.assertEqual(table("--runs", str(runs)), [["early_game-3/pickaxe", "6"], ["early_game-3/table", "1"]])

    def test_equal_caps_and_reordered_maps_are_one_version_and_one_row_and_real_differences_split(self):
        runs = self.runs(
            record("a", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z", cap_s=600, models={"main": "r/m", "decider": "r/d"}, switches={"crosshair": True, "pngLevel": 6}),
            record("b", "aaaaaaaaaaaa", "2026-10-24T10:00:00.000Z", cap_s=600.0, models={"decider": "r/d", "main": "r/m"}, switches={"pngLevel": 6.0, "crosshair": True}),
            record("c", "aaaaaaaaaaaa", "2026-10-24T11:00:00.000Z", cap_s=600, models={"main": "r/other", "decider": "r/d"}, switches={"crosshair": True, "pngLevel": 6}),
            record("d", "aaaaaaaaaaaa", "2026-10-24T12:00:00.000Z", cap_s=600, models={"main": "r/m", "decider": "r/d"}, switches={"crosshair": False, "pngLevel": 6}),
            record("e", "aaaaaaaaaaaa", "2026-10-24T13:00:00.000Z", cap_s=600, models={"main": "r/m", "decider": "r/d"}, switches={"crosshair": True, "pngLevel": 6}, source_frame_size={"width": 1280, "height": 720}),
        )
        rows = table("early_game-3/pickaxe", "--runs", str(runs))
        self.assertEqual([row[4] for row in rows[1:]], ["2", "1", "1", "1"])
        self.assertEqual(rows[1][3:5], ["854x480 decider=r/d main=r/m crosshair pngLevel=6", "2"])
        self.assertEqual(len({row[0] for row in rows[1:]}), 1)

    def test_runs_whose_agent_version_is_unknown_are_never_pooled(self):
        runs = self.runs(record("x", None, "2026-10-24T09:00:00.000Z", done_s=100), record("y", None, "2026-10-24T10:00:00.000Z", done_s=100))
        self.assertEqual([row[2] + " " + row[4] for row in table("early_game-3/pickaxe", "--runs", str(runs))[1:]], ["unknown 1", "unknown 1"])

    def test_a_record_of_a_schema_version_it_does_not_know_is_refused(self):
        runs = self.runs({**record("x", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z"), "schema_version": 2})
        with self.assertRaisesRegex(ValueError, "schema_version 2"):
            table("early_game-3/pickaxe", "--runs", str(runs))


class AgentVersion(unittest.TestCase):
    def test_the_version_names_the_commit_the_tracked_diff_and_the_untracked_files_and_is_unknown_where_the_manifest_cannot_tell(self):
        cases = (
            ({"commit": COMMIT, "dirty": False, "diffSha256": None, "untrackedSha256": None}, COMMIT[:12]),
            ({"commit": COMMIT, "dirty": True, "diffSha256": "d" * 64, "untrackedSha256": None}, f"{COMMIT[:12]}-dirty-dddddddd"),
            ({"commit": COMMIT, "dirty": False, "diffSha256": None, "untrackedSha256": "u" * 64}, f"{COMMIT[:12]}-untracked-uuuuuuuu"),
            ({"commit": COMMIT, "dirty": True, "diffSha256": "d" * 64, "untrackedSha256": "u" * 64}, f"{COMMIT[:12]}-dirty-dddddddd-untracked-uuuuuuuu"),
            ({"commit": COMMIT, "dirty": False, "diffSha256": None}, COMMIT[:12]),
            ({"commit": COMMIT, "dirty": True, "diffSha256": "e3b0c442" + "0" * 56}, None),
            ({"commit": None, "dirty": None}, None),
        )
        for code, version in cases:
            with self.subTest(code=code):
                self.assertEqual(run_record.agent_version(code), version)
