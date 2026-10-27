import hashlib
import subprocess
import json
import random
import socket
import sys
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from typing import cast
from unittest import mock

from liveeval import early_game, programming_agent, run, run_record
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
        self.assertEqual(description["client"], {"machine": socket.gethostname(), "minecraft": "1.21.11", "mod": "0.1.0", "mod_sha256": "cd34", "renderer": "OpenGL / test", "frame": {"width": 1280, "height": 720}, "fov": 90, "gamma": 1.0})
        self.assertEqual(description["agent"], {
            "image_id": "5a1db0c4", "protocol": 4, "models": {"main": "claude/claude-opus-5-5"}, "main_model": "main", "tools": {"available": ["bash", "say"], "disabled": ["say"]},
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
        client=run_record.Client(machine="hp", minecraft="1.21.11", mod="0.1.0", mod_sha256="cd34", renderer="OpenGL / NVE7 / Mesa", frame={"width": 854, "height": 480}, fov=90, gamma=1.0) | client,  # type: ignore[typeddict-item]
        agent=run_record.AgentSettings(
            image_id="5a1db0c4", protocol=4, models={"main": "claude/claude-opus-5-5"}, main_model="main", tools={"available": ["bash"], "disabled": []},
            resources={"spendUsd": 5}, pause={"maxPauseMs": 900000}, switches={"heightGrid": False, "pngLevel": None}, knowledge={"seedSha256": None}, args=[],
        ) | (agent or {}),  # type: ignore[typeddict-item]
        verifier="early_game-0123456789ab",
        restoration=run_record.Restoration(method="region-clone", region=[0, 0, 0, 1, 1, 1], world_settings=["time set noon"]),
        agent_manifest=run_record.ManifestRead(path="../agent/records/manifest.json", sha256="0" * 64),
    )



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
            changed = described(**rng.choice([{"fov": 70}, {"fov": 100}, {"gamma": 0.5}]))
            self.assertNotEqual(run_record.comparison(changed), run_record.comparison(described()))

    def test_runs_whose_code_spoke_another_broker_protocol_saw_other_observations_and_do_not_compare(self):
        self.assertNotEqual(run_record.comparison(described(agent={"protocol": 3})), run_record.comparison(described()))
        self.assertIsNone(run_record.comparison(described(agent={"protocol": None})))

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
