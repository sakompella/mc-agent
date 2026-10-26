import contextlib
import hashlib
import subprocess
import io
import json
import os
import random
import socket
from datetime import datetime
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import cast
from unittest import mock

from liveeval import backfill, early_game, programming_agent, run, run_record
from liveeval.early_game import Human
from liveeval.tests.fake_bridge import FakeBridge, client_answers
from liveeval.tests.test_early_game import HUMAN, PROGRAMMING_AGENT, TABLE_RUN, FakeClock, Sandbox, TelemetryWorld

COMMIT = "0445f10dbf580def86dd3a8311d551b6ca370688"


class JsonLinesTest(unittest.TestCase):
    def test_unicode_separators_in_broker_records_round_trip(self):
        event = {"kind": "log", "fields": {"message": "one\u2028two\u2029three\u0085four"}}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "trace.jsonl"
            path.write_text(json.dumps(event, ensure_ascii=False) + "\n")
            self.assertEqual(programming_agent.json_lines(path), [event])


class AgentSandbox(Sandbox):
    """A Sandbox with a fake bridge and client, for runs of the fake programming agent."""

    def setUp(self):
        super().setUp()
        token = self.root / "bridge-token"
        token.write_text("test-token")
        bridge = FakeBridge([(200, 1), (200, 2)])
        self.addCleanup(bridge.close)
        setting = mock.patch.object(run, "SET", replace(run.SET, bridge_url=bridge.url, bridge_token_file=token))
        frame = mock.patch.object(programming_agent.urllib.request, "urlopen")
        setting.start()
        frame.start().side_effect = client_answers()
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


class Written(AgentSandbox):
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
        self.assertEqual([(row[2], row[5], row[6], row[7]) for row in rows[1:]], [(f"{COMMIT[:12]}-dirty-9f2c41aa", "1", "1", "0"), ("unknown", "1", "1", "0"), ("unknown", "1", "1", "0")])

    def test_the_description_is_written_before_the_attempt_from_what_the_server_the_client_and_the_agents_first_manifest_said(self):
        world = TelemetryWorld(FakeClock(0.05), TABLE_RUN, player=run.PLAYER)
        written_at_start = []
        watch = early_game.watch

        def first_poll(*args, **kwargs):
            written_at_start.append(json.loads((run.RUNS_DIR / "described" / run_record.DESCRIPTION).read_text())["description"])
            return watch(*args, **kwargs)

        with mock.patch.object(early_game.server_telemetry, "fetch_events", return_value=""), mock.patch.object(early_game, "watch", first_poll):
            self.play("table", self.agent("--disable-tool", "say"), world=world, run_id="described")
        description = self.files("described")[0]["description"]
        self.assertEqual(written_at_start, [description])
        self.assertEqual(description["server"], {"paper": "1.21.11-132-c5eb079 (MC: 1.21.11)", "telemetry_plugin": "0.1.0", "telemetry_plugin_sha256": "ab12"})
        self.assertEqual(description["client"], {"machine": socket.gethostname(), "minecraft": "1.21.11", "mod": "0.1.0", "mod_sha256": "cd34", "renderer": "OpenGL / test", "frame": {"width": 1280, "height": 720}, "fov": 90})
        self.assertEqual(description["agent"], {
            "image_id": "5a1db0c4", "models": {"main": "claude/claude-opus-5-5"}, "main_model": "main", "tools": {"available": ["bash", "say"], "disabled": ["say"]},
            "resources": {"spendUsd": 5, "timeCapS": 600}, "pause": {"firstWaitMs": 2000, "maxWaitMs": 60000, "maxPauseMs": 900000},
            "switches": {"heightGrid": False, "crosshair": True, "entities": False, "pngLevel": None}, "knowledge": {"seedSha256": None}, "args": ["--disable-tool", "say"],
        })
        self.assertEqual((description["set"], description["verifier"], description["restoration"]["method"]), (run.SET.name, early_game.VERIFIER, "region-clone"))
        self.assertEqual(run_record.unknown(description), [])

    def test_the_evaluators_part_is_written_before_the_agent_process_starts_and_the_agents_part_names_the_manifest_it_came_from(self):
        popen = subprocess.Popen
        at_launch = []

        def launch(*args, **kwargs):
            at_launch.append(json.loads((run.RUNS_DIR / "launched" / run_record.DESCRIPTION).read_text()))
            return popen(*args, **kwargs)

        with mock.patch.object(programming_agent.subprocess, "Popen", launch):
            self.play("table", self.agent(), TABLE_RUN, real_pause=0.05, run_id="launched")
        before, after = at_launch[0], json.loads((run.RUNS_DIR / "launched" / run_record.DESCRIPTION).read_text())
        self.assertEqual(before["task"]["id"], "early_game-1/table")
        self.assertEqual((before["description"]["client"]["mod_sha256"], before["description"]["agent_manifest"]), ("cd34", None))
        self.assertEqual(before["description"] | {"agent": None, "agent_manifest": None}, after["description"] | {"agent": None, "agent_manifest": None})
        manifest = run.RUNS_DIR / "launched" / after["description"]["agent_manifest"]["path"]
        self.assertEqual(manifest.resolve(), (self.root / "agent-runs" / "launched" / "records" / "manifest.json").resolve())
        self.assertNotEqual(after["description"]["agent_manifest"]["sha256"], hashlib.sha256(manifest.read_bytes()).hexdigest())
        self.assertEqual(self.files("launched")[0]["description"], after["description"])

    def test_a_remote_servers_identity_is_what_it_reports_over_rcon_never_a_local_file(self):
        server_dir = self.root / "server-dir"
        (server_dir / "server").mkdir(parents=True)
        (server_dir / "server" / "version_history.json").write_text(json.dumps({"currentVersion": "LOCAL-NOT-REMOTE"}))
        settings = mock.patch.object(run, "SET", replace(run.SET, settings={**run.SET.settings, "MC_SERVER_SSH": "ssh remote-host", "MC_SERVER_DIR": str(server_dir)}))
        settings.start()
        self.addCleanup(settings.stop)
        with mock.patch.object(early_game.server_telemetry, "fetch_events", return_value=""):
            self.play("table", self.agent(), world=TelemetryWorld(FakeClock(0.05), TABLE_RUN, player=run.PLAYER), run_id="remote")
        self.assertEqual(self.files("remote")[0]["description"]["server"]["paper"], "1.21.11-132-c5eb079 (MC: 1.21.11)")

    def test_an_attempt_cut_short_during_play_leaves_its_description_and_no_record(self):
        with mock.patch.object(early_game, "watch", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.play("table", self.agent(), TABLE_RUN, real_pause=0.05, run_id="cut")
        self.assertFalse((run.RUNS_DIR / "cut" / run_record.FILE).exists())
        self.assertEqual(json.loads((run.RUNS_DIR / "cut" / run_record.DESCRIPTION).read_text())["description"]["agent"]["main_model"], "main")

    def test_a_human_plays_on_a_client_the_evaluator_cannot_see_so_its_run_compares_with_none(self):
        self.play("table", Human(HUMAN), TABLE_RUN, real_pause=0.05, run_id="human")
        description = self.files("human")[0]["description"]
        self.assertIsNone(description["agent"])
        self.assertEqual(run_record.unknown(description)[:3], ["server.paper", "server.telemetry_plugin", "server.telemetry_plugin_sha256"])
        self.assertIn("client.fov", run_record.unknown(description))
        self.assertIsNone(run_record.comparison(description))


def described(set_name: str = "lamo", agent: dict | None = None, **client) -> run_record.Description:
    return run_record.Description(
        set=set_name,
        server=run_record.Server(paper="1.21.11-132-c5eb079 (MC: 1.21.11)", telemetry_plugin="0.1.0", telemetry_plugin_sha256="ab12"),
        client=run_record.Client(machine="hp", minecraft="1.21.11", mod="0.1.0", mod_sha256="cd34", renderer="OpenGL / NVE7 / Mesa", frame={"width": 854, "height": 480}, fov=90) | client,  # type: ignore[typeddict-item]
        agent=run_record.AgentSettings(
            image_id="5a1db0c4", models={"main": "claude/claude-opus-5-5"}, main_model="main", tools={"available": ["bash"], "disabled": []},
            resources={"spendUsd": 5}, pause={"maxPauseMs": 900000}, switches={"heightGrid": False, "pngLevel": None}, knowledge={"seedSha256": None}, args=[],
        ) | (agent or {}),  # type: ignore[typeddict-item]
        verifier="early_game-0123456789ab",
        restoration=run_record.Restoration(method="region-clone", region=[0, 0, 0, 1, 1, 1], world_settings=["time set noon"]),
        agent_manifest=run_record.ManifestRead(path="../agent/records/manifest.json", sha256="0" * 64),
    )


def record(run_id: str, version: str | None, started_at: str, done_s: float | None = None, status: str = "ok", cap_s: float = 300, task: str = "pickaxe", description: run_record.Description | None = None, **agent) -> dict:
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
        "description": description or described(),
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
        self.assertEqual(rows[0][:12], ["task", "cap_s", "agent", "trial", "settings", "attempts", "failed", "valid", "completed", "rate", "median_completed_s", "best_s"])
        self.assertEqual([row[1:3] + row[5:12] for row in rows[1:]], [
            ["300", "aaaaaaaaaaaa", "3", "0", "2", "1", "50%", "280", "280"],
            ["300", "bbbbbbbbbbbb", "2", "0", "2", "2", "100%", "175", "150"],
            ["1800", "bbbbbbbbbbbb", "1", "0", "1", "1", "100%", "400", "400"],
        ])
        self.assertEqual({row[3] for row in rows[1:]}, {run_record.comparison(described())})
        self.assertEqual(table("--runs", str(runs)), [["early_game-3/pickaxe", "6"], ["early_game-3/table", "1"]])

    def test_runs_split_by_set_client_mod_build_and_agent_settings_and_reordered_maps_and_equal_numbers_do_not_split_them(self):
        runs = self.runs(
            record("a", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}})),
            record("b", "aaaaaaaaaaaa", "2026-10-24T10:00:00.000Z", cap_s=600.0, description=described(agent={"models": {"decider": "r/d", "main": "r/m"}, "pause": {"maxPauseMs": 900000.0}})),
            record("c", "aaaaaaaaaaaa", "2026-10-24T11:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 0}})),
            record("d", "aaaaaaaaaaaa", "2026-10-24T12:00:00.000Z", cap_s=600, description=described("lamo_b", agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}})),
            record("e", "aaaaaaaaaaaa", "2026-10-24T13:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}}, renderer="Metal / Apple M4")),
            record("f", "aaaaaaaaaaaa", "2026-10-24T14:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}}, fov=70)),
            record("g", "aaaaaaaaaaaa", "2026-10-24T15:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}}, mod_sha256="ef56")),
            record("h", "aaaaaaaaaaaa", "2026-10-24T16:00:00.000Z", cap_s=600, description=described(agent={"models": {"main": "r/m", "decider": "r/d"}, "pause": {"maxPauseMs": 900000}, "knowledge": {"seedSha256": "ab" * 32}})),
        )
        rows = table("early_game-3/pickaxe", "--runs", str(runs))
        self.assertEqual([row[5] for row in rows[1:]], ["2", "1", "1", "1", "1", "1", "1"])
        self.assertEqual(len({row[3] for row in rows[1:]}), 7)
        self.assertEqual(len({row[0] for row in rows[1:]}), 1)

    def test_a_run_whose_description_is_missing_or_partly_unknown_is_a_row_of_its_own(self):
        missing = record("old", "aaaaaaaaaaaa", "2026-10-24T08:00:00.000Z", done_s=100)
        del missing["description"]
        runs = self.runs(
            missing,
            record("x", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z", done_s=100, description=described(fov=None, mod=None)),
            record("y", "aaaaaaaaaaaa", "2026-10-24T10:00:00.000Z", done_s=100, description=described(fov=None, mod=None)),
            record("z", "aaaaaaaaaaaa", "2026-10-24T11:00:00.000Z", done_s=100),
        )
        self.assertEqual([(row[3], row[5]) for row in table("early_game-3/pickaxe", "--runs", str(runs))[1:]], [("none", "1"), ("unknown: mod,fov", "1"), ("unknown: mod,fov", "1"), (run_record.comparison(described()), "1")])

    def test_runs_whose_agent_version_is_unknown_are_never_pooled(self):
        runs = self.runs(record("x", None, "2026-10-24T09:00:00.000Z", done_s=100), record("y", None, "2026-10-24T10:00:00.000Z", done_s=100))
        self.assertEqual([row[2] + " " + row[5] for row in table("early_game-3/pickaxe", "--runs", str(runs))[1:]], ["unknown 1", "unknown 1"])

    def test_a_record_of_a_schema_version_it_does_not_know_is_refused(self):
        runs = self.runs({**record("x", "aaaaaaaaaaaa", "2026-10-24T09:00:00.000Z"), "schema_version": 2})
        with self.assertRaisesRegex(ValueError, "schema_version 2"):
            table("early_game-3/pickaxe", "--runs", str(runs))


class Comparison(unittest.TestCase):
    FIELDS = (("server", "paper"), ("server", "telemetry_plugin"), *(("client", name) for name in run_record.Client.__annotations__), *(("agent", name) for name in run_record.AgentSettings.__annotations__ if name != "args"))

    def test_two_descriptions_compare_exactly_when_nothing_in_them_is_unknown_and_they_are_equal_up_to_key_order_and_number_type(self):
        rng = random.Random(140)
        for _ in range(300):
            blanked = {field for field in self.FIELDS if rng.random() < 0.08}
            one = described()
            for section, name in blanked:
                one[section][name] = None  # type: ignore[literal-required]
            two = json.loads(json.dumps(one), parse_int=float, object_pairs_hook=lambda pairs: dict(rng.sample(pairs, len(pairs))))
            key = run_record.comparison(one)
            self.assertEqual(key is None, bool(blanked))
            self.assertEqual(sorted(run_record.unknown(one)), sorted(f"{section}.{name}" for section, name in blanked))
            self.assertEqual(run_record.comparison(two), key)
            changed = described(fov=rng.choice([70, 80, 100]))
            self.assertNotEqual(run_record.comparison(changed), run_record.comparison(described()))

    def test_which_manifest_the_agents_settings_were_read_from_does_not_split_runs(self):
        self.assertEqual(run_record.comparison(described() | {"agent_manifest": run_record.ManifestRead(path="elsewhere", sha256="1" * 64)}), run_record.comparison(described()))

    def test_a_humans_missing_agent_is_not_unknown(self):
        self.assertEqual(run_record.unknown(described() | {"agent": None}), [])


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


OLD_RESULT = {
    "task": "pickaxe", "objective": "Make a stone pickaxe.", "scenario": "early_game-3", "family": "early_game", "seed": 3, "scene_digest": "bb7e0ff966ff",
    "set": "lamo", "label": "opus", "player": "lamo", "run_id": "20261023-101500-early_game-3-pickaxe-opus", "seconds": 1800, "run_s": 900.4, "paused_s": 0,
    "unresumed_wait": False, "end": "done", "done": True, "time_to_done_s": 880.2, "milestones": {"log": 30.1, "stone_pickaxe": 880.2}, "deaths": 1,
    "region": [872, 52, 82, 928, 92, 148], "left_region": False, "left_region_s": None, "mode": "agent", "agent": "programming",
    "agent_cmd": ["bun", "src/cli.ts", "agent"], "agent_args": [], "source_frame_size": {"width": 854, "height": 480}, "agent_outcome": "stopped",
    "mind_turns": 40, "model_calls": {"mind": 40}, "cost_usd": 0, "inputs_applied": 90, "inputs_refused": 1, "rate_limited_calls": 0, "repl_evaluations": 30,
    "jobs": 0, "papercuts": 2, "status": "ok",
}


class Backfill(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.runs = self.root / "runs"

    def old_run(self, run_id: str, result: dict | None, manifest: dict | None = None) -> Path:
        run_dir = self.runs / run_id
        run_dir.mkdir(parents=True)
        agent_dir = self.root / "agent-runs" / run_id
        if result is not None:
            (run_dir / "result.json").write_text(json.dumps(result | {"run_id": run_id, "run_dir": f"/elsewhere/{run_id}", "agent_run_dir": str(agent_dir)}))
        if manifest is not None:
            (agent_dir / "records").mkdir(parents=True)
            (agent_dir / "control").mkdir()
            (agent_dir / "records" / "manifest.json").write_text(json.dumps(manifest))
            (agent_dir / "control" / "trace.jsonl").write_text(json.dumps({"kind": "turn", "status": "ok", "name": "main", "attrs": {"tokens": {"input": 5, "output": 7}}}) + "\n")
        return run_dir

    def test_old_runs_get_a_backfilled_record_where_their_files_allow_and_a_reason_where_not(self):
        manifest = {"code": {"commit": COMMIT, "dirty": False, "diffSha256": None}, "models": {"main": {"route": "claude", "model": "claude-opus-5-5"}}, "switches": {"heightGrid": True}}
        good = self.old_run("20261023-101500-early_game-3-pickaxe-opus", OLD_RESULT, manifest)
        self.old_run("20261023-111500-early_game-3-pickaxe-old", {key: value for key, value in OLD_RESULT.items() if key != "unresumed_wait"}, manifest)
        self.old_run("20261023-121500-early_game-3-pickaxe-gone", OLD_RESULT)
        self.old_run("20261023-131500-early_game-3-pickaxe-crashed", None)
        self.old_run("20261023-141500-gold-0-baseline", {"scene": "gold", "family": "gold"})
        kept = self.old_run("20261023-151500-early_game-3-pickaxe-kept", OLD_RESULT, manifest)
        (kept / "run.json").write_text("{}")
        with contextlib.redirect_stdout(io.StringIO()) as output:
            backfill.main(["--runs", str(self.runs)])
        lines = output.getvalue().splitlines()
        self.assertEqual(lines[-1], "1 written, 5 skipped")
        self.assertIn("skip   20261023-111500-early_game-3-pickaxe-old: result.json lacks unresumed_wait", lines)
        self.assertTrue(any(line.startswith("skip   20261023-121500-early_game-3-pickaxe-gone: no agent manifest") for line in lines))
        self.assertIn("skip   20261023-131500-early_game-3-pickaxe-crashed: no result.json", lines)
        self.assertIn("skip   20261023-141500-gold-0-baseline: not an early-game run", lines)
        self.assertIn("skip   20261023-151500-early_game-3-pickaxe-kept: has a run record", lines)
        self.assertEqual((kept / "run.json").read_text(), "{}")
        record = cast(run_record.Scored, run_record.load(good / "run.json"))
        assert record["usage"] is not None
        self.assertEqual((record["backfilled"], record["agent"]["version"], record["trial"]["run_dir"]), (True, COMMIT[:12], str(good)))
        self.assertEqual(record["task"]["version"], run_record.task_version("bb7e0ff966ff", "Make a stone pickaxe.", 1800.0))
        self.assertEqual(record["usage"]["tokens"], {"input": 5, "output": 7, "cache_read": 0, "cache_write": 0})
        self.assertEqual(record["trial"]["ended_at"], run_record.utc(datetime.fromtimestamp(os.path.getmtime(good / "result.json"))))
        old = json.loads((good / "result.json").read_text())
        self.assertEqual(run_record.result(record), old | {"run_dir": str(good), "server": None, "client_frames": None, "tokens": record["usage"]["tokens"]})
