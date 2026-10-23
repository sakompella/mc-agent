import json
import math
import sys
import time
import tempfile
import textwrap
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from liveeval import run, server_telemetry
from liveeval.scene import Scene
from liveeval.tests.fake_server import answer_respawn_query, answer_world_copy

AGENT = textwrap.dedent(
    """
    import json, os, sys, time
    log = sys.argv[sys.argv.index("--log") + 1]
    context = json.loads(os.environ["LAMO_RUN_CONTEXT"])
    time.sleep(0.5)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": 0, "error": None}
    open(log, "w").write(json.dumps(line) + "\\n")
    open(os.environ["LAMO_RUN_DIR"] + "/context.json", "w").write(json.dumps(context))
    print("outcome: time")
    """
)
ALL_REFUSED_AGENT = textwrap.dedent(
    """
    import json, sys, time
    log = sys.argv[sys.argv.index("--log") + 1]
    time.sleep(0.5)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": True, "error": None, "refused": "stale-basis"}
    other = {**line, "dropped_stale": False, "refused": "wrong-owner"}
    open(log, "w").write("".join(json.dumps(x) + "\\n" for x in (line, line, other)))
    print("outcome: time")
    """
)
EVENTS_AGENT = textwrap.dedent(
    """
    import json, os, sys, time
    log = sys.argv[sys.argv.index("--log") + 1]
    time.sleep(0.5)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": False, "error": None, "refused": None}
    open(log, "w").write(json.dumps(line) + "\\n")
    move = {"kind": "action", "at": 100, "action": "a1", "state": {"kind": "running", "action": {"id": "a1", "proposal": {"intent": {"kind": "move"}}}}}
    done = {"kind": "action", "at": 350, "action": "a1", "state": {"kind": "terminal", "id": "a1"}}
    late = {"kind": "decision-started", "at": 400, "basis": {"path": "movement"}, "observation": {"receivedAt": 300, "captureAgeUpperMs": 250}}
    open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "w").write("".join(json.dumps({"t": "x", "kind": e["kind"], "event": e}) + "\\n" for e in (move, done, late)))
    print("outcome: time")
    """
)
CLAIM_AGENT = textwrap.dedent(
    """
    import datetime, json, os, sys, time
    log = sys.argv[sys.argv.index("--log") + 1]
    time.sleep(0.6)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": False, "error": None, "refused": None}
    open(log, "w").write(json.dumps(line) + "\\n")
    now = lambda: datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    events = [{"t": now(), "kind": "boot"}, {"t": now(), "kind": "claim", "text": "done"}, {"t": now(), "kind": "claim", "text": "done again"}]
    open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "w").write("".join(json.dumps(e) + "\\n" for e in events))
    print("outcome: reached")
    """
)
ARGV_AGENT = AGENT.replace('print("outcome: time")', 'open(os.environ["LAMO_RUN_DIR"] + "/argv.json", "w").write(json.dumps(sys.argv[1:]))\nprint("outcome: time")')
WAITED_OUT_AGENT = AGENT.replace(
    'print("outcome: time")',
    'open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "w").write(json.dumps({"t": "x", "kind": "rate-limit-wait", "service": "mind", "status": 429, "wait_ms": 2000}) + "\\n")\nprint("outcome: time")',
)
PAUSED_AGENT = textwrap.dedent(
    """
    import json, os, sys, time
    log = sys.argv[sys.argv.index("--log") + 1]
    events = open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "a", buffering=1)
    time.sleep(0.3)
    events.write(json.dumps({"t": "x", "kind": "rate-limit-wait", "service": "mind", "status": 429, "wait_ms": 1000}) + "\\n")
    time.sleep(1.0)
    events.write(json.dumps({"t": "x", "kind": "rate-limit-resume", "paused_ms": 1000}) + "\\n")
    time.sleep(0.3)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": 0, "error": None}
    open(log, "w").write(json.dumps(line) + "\\n")
    print("outcome: time")
    """
)
STILL_PAUSED_AGENT = PAUSED_AGENT.replace('events.write(json.dumps({"t": "x", "kind": "rate-limit-resume", "paused_ms": 1000}) + "\\n")', "")
REFUSED_CALL_AGENT = AGENT.replace(
    'print("outcome: time")',
    'open(os.environ["LAMO_RUN_DIR"] + "/calls.jsonl", "w").write(json.dumps({"service": "mind", "error": {"why": "transport", "message": "HTTP 429: slow down"}}) + "\\n")\nprint("outcome: time")',
)
GAVE_UP_AGENT = AGENT.replace('print("outcome: time")', 'print("outcome: rate-limited")')
NO_EVENTS_CLAIM_AGENT = AGENT.replace('print("outcome: time")', 'print("outcome: reached")')
SILENT_AGENT = "import sys; sys.exit(3)"
HANGING_AGENT = "import time; time.sleep(60)"
real_sleep = time.sleep


def short_sleep(seconds: float) -> None:
    real_sleep(min(seconds, 0.02))


class FakeRcon:
    """Answers the commands run_scene sends. The player stands at the scene's start the whole time."""

    sent: list[str] = []
    pos = "[900.5d, 77.0d, 101.5d]"
    respawn = ""  # the whole `respawn` compound, answered one field at a time; a spawnpoint command replaces it, as on the server
    online = True
    refusal = ""  # when set, a spawnpoint command answers this instead of taking effect
    frozen_in_record: list[bool | None] = []  # the record's "frozen" at each tick command

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def command(self, text):
        FakeRcon.sent.append(text)
        if text.startswith("tick "):
            FakeRcon.frozen_in_record.append(json.loads(run.CHANGES.read_text()).get("frozen"))
        if text.startswith("data get entity lamo Pos"):
            return f"lamo has the following entity data: {FakeRcon.pos}"
        if text.startswith("data get entity lamo Fire"):
            return "lamo has the following entity data: -1s"
        if text.startswith("data get entity lamo respawn"):
            return answer_respawn_query(FakeRcon.respawn, text)
        dimension, _, spawnpoint = text.removeprefix("execute in ").partition(" run ") if text.startswith("execute in ") else ("minecraft:overworld", "", text)
        if spawnpoint.startswith("spawnpoint lamo"):
            if FakeRcon.refusal:
                return FakeRcon.refusal
            if not FakeRcon.online:
                return "No player was found"
            x, y, z, yaw, pitch = spawnpoint.split()[2:]
            FakeRcon.respawn = f'lamo has the following entity data: {{dimension: "{dimension}", forced: 1b, pitch: {float(pitch)}f, pos: [I; {x}, {y}, {z}], yaw: {float(yaw)}f}}'
            return f"Set spawn point to {x}, {y}, {z} [{yaw}] in {dimension} for lamo"
        return answer_world_copy(text)


class CutAtFreeze(FakeRcon):
    """A run's first connection, whose `tick freeze` reaches the server and is then cut: by Ctrl-C in the middle of the reply, or, when
    `dropping`, by the connection dropping, after which it fails every command. Later connections work."""

    dropping = False
    opened = 0

    def __init__(self):
        CutAtFreeze.opened += 1
        self.cut, self.dropped = CutAtFreeze.opened == 1, False

    def command(self, text):
        if self.dropped:
            raise ConnectionResetError("connection reset by peer")
        reply = super().command(text)
        if self.cut and text == "tick freeze":
            if not CutAtFreeze.dropping:
                raise KeyboardInterrupt
            self.dropped = True
        return reply


class DroppedWhilePolling(FakeRcon):
    """A run's first connection drops at the first position read. Later connections work."""

    opened = 0

    def __init__(self):
        DroppedWhilePolling.opened += 1
        self.first = DroppedWhilePolling.opened == 1

    def command(self, text):
        if self.first and text.startswith("data get entity lamo Pos"):
            raise ConnectionResetError("connection reset by peer")
        return super().command(text)


class RunScene(unittest.TestCase):
    def setUp(self):
        FakeRcon.respawn, FakeRcon.online, FakeRcon.refusal = "", True, ""

    def run_it(self, agent_source: str, scene: Scene, agent_args: tuple[str, ...] = (), rcon: type[FakeRcon] = FakeRcon):
        FakeRcon.sent, FakeRcon.frozen_in_record = [], []
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            agent = root / "agent.py"
            agent.write_text(agent_source)
            patches = [
                mock.patch.object(run, "RUNS_DIR", root / "runs"),
                mock.patch.object(run, "CHANGES", root / "changes.json"),
                mock.patch.object(run, "RESPAWN_RECORD", root / "respawn.json"),
                mock.patch.object(run, "ARENA_LOCK", root / "arena.lock"),
                mock.patch.object(run, "Rcon", rcon),
                mock.patch.object(run.time, "sleep", short_sleep),
                mock.patch.object(server_telemetry, "start_run", side_effect=server_telemetry.Unavailable("no plugin")),
            ]
            for p in patches:
                p.start()
            try:
                try:
                    result = run.run_scene(scene, "fake", 1.0, [sys.executable, str(agent)], agent_args, context={"suite": "t", "layout": "x-1"})
                except run.RunFailed as failed:
                    return None, failed, root
                files = {p.name: p.read_text() for p in (root / "runs" / result["run_id"]).iterdir()}
                return result, files, root
            finally:
                for p in patches:
                    p.stop()

    def test_a_run_leaves_the_files_the_log_runs_contract_names(self):
        result, files, _ = self.run_it(AGENT, Scene.from_seed("lava", 0))
        self.assertLessEqual({"steps.jsonl", "positions.jsonl", "result.json", "agent.stderr.log", "context.json"}, set(files))
        self.assertEqual(json.loads(files["result.json"])["run_id"], result["run_id"])
        self.assertEqual(result["log"], str(Path(result["run_dir"]) / "steps.jsonl"))

    def test_the_agent_gets_the_run_dir_and_the_scene_in_its_environment(self):
        result, files, _ = self.run_it(AGENT, Scene.from_seed("wall", 1))
        context = json.loads(files["context.json"])
        self.assertEqual((context["family"], context["seed"], context["suite"], context["layout"], context["label"]), ("wall", 1, "t", "x-1", "fake"))
        self.assertEqual(context["scene_digest"], Scene.from_seed("wall", 1).digest)

    def test_the_result_scores_against_the_scene_and_names_it(self):
        result, _, _ = self.run_it(AGENT, Scene.from_seed("lava", 0))
        self.assertEqual((result["scenario"], result["family"], result["seed"]), ("lava-0", "lava", 0))
        self.assertEqual(result["agent_outcome"], "time")
        self.assertEqual((result["lava_entries"], result["fall_entries"], result["has_lava"], result["has_drop"]), (0, 0, True, False))
        self.assertFalse(result["reached_target"])
        self.assertEqual(result["server"]["status"], "off: no plugin")

    def test_the_default_set_adds_no_agent_flags_and_is_recorded(self):
        result, files, _ = self.run_it(ARGV_AGENT, Scene.from_seed("gold", 0), ("--mode", "careful"))
        self.assertEqual(json.loads(files["argv.json"])[-2:], ["--mode", "careful"])
        self.assertNotIn("--bridge-url", json.loads(files["argv.json"]))
        self.assertEqual(result["set"], "lamo")

    def test_a_named_sets_bridge_flags_come_before_the_runs_own_so_those_win(self):
        set_flags = ["--bridge-url", "http://127.0.0.1:8767", "--bridge-token-file", "/t/b.token"]
        with mock.patch.object(run, "SET", run.site_env.Set("lamo_b", {}, "lamo_b", "http://127.0.0.1:8767", Path("/t/b.token"))):
            result, files, _ = self.run_it(ARGV_AGENT, Scene.from_seed("gold", 0), ("--bridge-token-file", "/mine"))
        argv = json.loads(files["argv.json"])
        self.assertEqual(argv[argv.index("--log") + 2 :], [*set_flags, "--bridge-token-file", "/mine"])
        self.assertEqual(result["set"], "lamo_b")

    def test_a_run_where_every_decision_was_refused_is_scored_with_zero_applied(self):
        result, files, _ = self.run_it(ALL_REFUSED_AGENT, Scene.from_seed("lava", 0))
        self.assertIsNotNone(result, f"the run failed: {files}")
        self.assertEqual((result["applied"], result["stale_drops"]), (0, 2))
        self.assertEqual(result["refusals"], {"stale-basis": 2, "wrong-owner": 1})
        self.assertGreater(result["decisions_per_s"], 0)
        self.assertEqual(json.loads(files["result.json"])["refusals"], result["refusals"])

    def test_the_result_counts_stale_starts_and_the_time_with_movement_keys_held_from_the_agents_events(self):
        result, files, _ = self.run_it(EVENTS_AGENT, Scene.from_seed("gold", 0))
        self.assertIsNotNone(result, f"the run failed: {files}")
        self.assertEqual((result["stale_starts"], result["movement_held_s"]), ({"movement": 1}, 0.25))
        self.assertAlmostEqual(result["movement_held_share"], 0.25 / result["run_s"], delta=0.05)
        self.assertEqual(json.loads(files["result.json"])["stale_starts"], {"movement": 1})

    def test_a_refusal_waited_out_paused_leaves_a_run_valid_and_one_a_call_got_as_its_answer_or_a_rate_limited_outcome_does_not(self):
        for agent, calls, status in ((AGENT, 0, "ok"), (WAITED_OUT_AGENT, 0, "ok"), (REFUSED_CALL_AGENT, 1, "rate-limited"), (GAVE_UP_AGENT, 0, "rate-limited")):
            with self.subTest(status=status, calls=calls):
                result, files, _ = self.run_it(agent, Scene.from_seed("gold", 0))
                self.assertIsNotNone(result, f"the run failed: {files}")
                self.assertEqual((result["rate_limited_calls"], result["status"]), (calls, status))
                self.assertEqual(json.loads(files["result.json"])["status"], status)

    def test_the_game_is_frozen_while_the_agent_waits_out_a_rate_limit_and_the_pause_is_not_scored_time(self):
        result, files, _ = self.run_it(PAUSED_AGENT, Scene.from_seed("gold", 0))
        self.assertIsNotNone(result, f"the run failed: {files}")
        ticks = [c for c in FakeRcon.sent if c.startswith("tick ")]
        self.assertEqual(ticks, ["tick freeze", "tick unfreeze"])
        self.assertEqual(FakeRcon.frozen_in_record, [True, True], "the freeze is in the world-change record from before the freeze to after the unfreeze")
        self.assertAlmostEqual(result["paused_s"], 1.0, delta=0.3)
        self.assertLess(result["run_s"], 1.0, "the agent ran 1.6 s, 1 s of it paused")
        self.assertEqual(result["status"], "ok", "waits that all resumed leave the run valid")

    def test_an_agent_that_ends_paused_leaves_the_game_unfrozen(self):
        result, files, _ = self.run_it(STILL_PAUSED_AGENT, Scene.from_seed("gold", 0))
        self.assertIsNotNone(result, f"the run failed: {files}")
        ticks = [c for c in FakeRcon.sent if c.startswith("tick ")]
        self.assertEqual(ticks, ["tick freeze", "tick unfreeze"])
        self.assertLess(FakeRcon.sent.index("tick unfreeze"), max(i for i, c in enumerate(FakeRcon.sent) if c == f"tp {run.PLAYER} {run.SPAWN_POSE}"))

    def test_a_run_cut_off_at_the_freeze_by_ctrl_c_or_a_dropped_connection_leaves_the_game_unfrozen_and_the_arena_restored(self):
        for dropping, cut in ((False, KeyboardInterrupt), (True, ConnectionResetError)):
            with self.subTest(cut=cut.__name__), mock.patch.object(CutAtFreeze, "dropping", dropping), mock.patch.object(CutAtFreeze, "opened", 0):
                with self.assertRaises(cut):
                    self.run_it(STILL_PAUSED_AGENT, Scene.from_seed("gold", 0), rcon=CutAtFreeze)
                self.assertEqual([c for c in FakeRcon.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
                self.assertLess(FakeRcon.sent.index("tick unfreeze"), max(i for i, c in enumerate(FakeRcon.sent) if c == f"tp {run.PLAYER} {run.SPAWN_POSE}"), "unfrozen before the arena is put back")
                self.assertTrue(FakeRcon.sent[-1].startswith("scoreboard objectives remove"), "the whole put-back ran")

    def test_a_run_whose_polling_fails_ends_its_agent(self):
        real_popen, started = run.subprocess.Popen, []

        def popen(*args, **kwargs):
            started.append(real_popen(*args, **kwargs))
            return started[-1]

        with mock.patch.object(run.subprocess, "Popen", popen), mock.patch.object(DroppedWhilePolling, "opened", 0), self.assertRaises(ConnectionResetError):
            self.run_it(HANGING_AGENT, Scene.from_seed("gold", 0), rcon=DroppedWhilePolling)
        agent = started[0]
        self.addCleanup(agent.kill)
        self.assertIsNotNone(agent.poll(), "the agent still runs after the run ended")
        self.assertEqual(FakeRcon.sent[-1], "scoreboard objectives remove deaths")

    def test_a_restore_unfreezes_a_game_a_dead_run_left_frozen(self):
        FakeRcon.sent = []
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "CHANGES", Path(d) / "changes.json"):
            run.CHANGES.write_text(json.dumps({"box": [0, 0, 0, 1, 1, 1], "backup_dx": run.BACKUP_DX, "frozen": True}))
            run.restore_box(FakeRcon())
            self.assertEqual(FakeRcon.sent[0], "tick unfreeze")
            self.assertFalse(run.CHANGES.exists())

    def test_an_agent_without_events_has_no_control_numbers(self):
        result, _, _ = self.run_it(AGENT, Scene.from_seed("gold", 0))
        self.assertEqual((result["stale_starts"], result["movement_held_s"], result["movement_held_share"]), (None, None, None))

    def test_a_claim_far_from_the_target_is_claimed_before_reached_and_the_run_did_not_reach(self):
        result, files, _ = self.run_it(CLAIM_AGENT, Scene.from_seed("gold", 0))
        self.assertIsNotNone(result, f"the run failed: {files}")
        self.assertEqual((result["reached_target"], result["claimed"], result["claimed_before_reached"]), (False, True, True))
        self.assertGreater(result["first_claim_s"], 0.5)
        self.assertLess(result["first_claim_s"], 5)
        self.assertEqual(json.loads(files["result.json"])["claimed_before_reached"], True)

    def test_a_claim_after_the_server_reach_time_is_not_early(self):
        scene = Scene.from_seed("gold", 0)
        FakeRcon.pos = "[%.1fd, 77.0d, %.1fd]" % scene.target
        try:
            result, files, _ = self.run_it(CLAIM_AGENT, scene)
        finally:
            FakeRcon.pos = "[900.5d, 77.0d, 101.5d]"
        self.assertIsNotNone(result, f"the run failed: {files}")
        self.assertEqual((result["reached_target"], result["claimed"], result["claimed_before_reached"]), (True, True, False))
        self.assertLess(result["time_to_reach_s"], result["first_claim_s"])

    def test_a_run_with_no_claim_has_not_claimed_and_is_not_early(self):
        result, _, _ = self.run_it(EVENTS_AGENT, Scene.from_seed("gold", 0))
        self.assertEqual((result["claimed"], result["first_claim_s"], result["claimed_before_reached"]), (False, None, False))

    def test_an_agent_without_events_that_ends_with_outcome_reached_claimed_at_a_time_nobody_knows(self):
        result, _, _ = self.run_it(NO_EVENTS_CLAIM_AGENT, Scene.from_seed("gold", 0))
        self.assertEqual((result["claimed"], result["first_claim_s"], result["claimed_before_reached"]), (True, None, True))
        self.assertFalse(result["reached_target"])

    def test_the_arena_is_saved_built_and_put_back_with_the_player_parked_first(self):
        self.run_it(AGENT, Scene.from_seed("cliff", 1))
        sent = FakeRcon.sent
        self.assertTrue(any(c.startswith("clone") for c in sent))
        park, build, last_clone = (next(i for i, c in enumerate(sent) if c.startswith(prefix)) for prefix in ("tp lamo 880.5", "fill", "clone"))
        self.assertLess(last_clone, park)
        self.assertLess(park, build)
        self.assertEqual(sent[-2:], ["gamerule immediate_respawn false", "scoreboard objectives remove deaths"])

    def test_an_agent_that_dies_without_an_outcome_is_a_failed_run_and_the_arena_is_still_restored(self):
        _, failed, _ = self.run_it(SILENT_AGENT, Scene.from_seed("gold", 0))
        self.assertIsInstance(failed, run.RunFailed)
        self.assertIn("exit 3", str(failed))
        self.assertEqual(FakeRcon.sent[-1], "scoreboard objectives remove deaths")

    def spawnpoints(self) -> list[str]:
        return [c for c in FakeRcon.sent if c.startswith("spawnpoint")]

    def test_a_death_respawns_at_the_scenes_start_and_the_spawnpoint_it_had_comes_back(self):
        FakeRcon.respawn = 'lamo has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: 90.0f}'
        scene = Scene.from_seed("lava", 6)
        self.run_it(AGENT, scene)
        start = scene.start
        self.assertEqual(self.spawnpoints(), [f"spawnpoint lamo {math.floor(start.x)} {math.floor(start.y)} {math.floor(start.z)} {start.yaw} {start.pitch}", "spawnpoint lamo 12 70 -5 90 0"])
        self.assertLess(FakeRcon.sent.index(self.spawnpoints()[0]), FakeRcon.sent.index("gamerule immediate_respawn false"))

    def test_a_player_with_no_spawnpoint_gets_the_world_spawn_back(self):
        FakeRcon.respawn = ""
        self.run_it(AGENT, Scene.from_seed("gold", 0))
        self.assertEqual(self.spawnpoints()[-1], run.WORLD_SPAWN.command())

    def test_the_spawnpoint_is_put_back_after_a_failed_run_too(self):
        FakeRcon.respawn = 'lamo has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: 90.0f}'
        _, failed, _ = self.run_it(SILENT_AGENT, Scene.from_seed("gold", 0))
        self.assertIsInstance(failed, run.RunFailed)
        self.assertEqual(self.spawnpoints()[-1], "spawnpoint lamo 12 70 -5 90 0")

    def test_a_missing_agent_program_is_a_failed_run(self):
        FakeRcon.sent = []
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"), mock.patch.object(run, "CHANGES", Path(d) / "c.json"), mock.patch.object(run, "RESPAWN_RECORD", Path(d) / "r.json"), mock.patch.object(run, "ARENA_LOCK", Path(d) / "l"), mock.patch.object(run, "Rcon", FakeRcon), mock.patch.object(run.time, "sleep", short_sleep), mock.patch.object(server_telemetry, "start_run", side_effect=server_telemetry.Unavailable("x")):
            with self.assertRaises(run.RunFailed):
                run.run_scene(Scene.from_seed("gold", 0), "fake", 1.0, ["/no/such/agent"])


class RespawnRecord(unittest.TestCase):
    ORIGINAL = 'lamo has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: 90.0f}'

    def setUp(self):
        FakeRcon.sent, FakeRcon.respawn, FakeRcon.online, FakeRcon.refusal = [], self.ORIGINAL, True, ""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.record = Path(directory.name) / "respawn.json"
        for patch in (mock.patch.object(run, "RESPAWN_RECORD", self.record), mock.patch.object(run, "CHANGES", Path(directory.name) / "changes.json")):
            patch.start()
            self.addCleanup(patch.stop)
        self.rcon = FakeRcon()
        self.scene = Scene.from_seed("lava", 6)

    def test_the_spawnpoint_is_recorded_before_it_is_changed(self):
        class Spying(FakeRcon):
            recorded_at_each_change: list[bool] = []

            def command(self, text):
                if text.startswith("spawnpoint"):
                    Spying.recorded_at_each_change.append(run_record.exists())
                return super().command(text)

        run_record = self.record
        run.set_respawn(Spying(), self.scene.start)
        self.assertEqual(Spying.recorded_at_each_change, [True])
        self.assertEqual(run.Respawn(**json.loads(self.record.read_text())), run.Respawn(12, 70, -5, 90.0, 0.0))

    def test_after_a_crash_the_next_run_puts_back_the_spawnpoint_from_before_the_crashed_one(self):
        run.set_respawn(self.rcon, self.scene.start)  # this run dies before restoring
        run.set_respawn(self.rcon, Scene.from_seed("gold", 0).start)  # the next one, which would otherwise record the first scene's start
        run.restore_world(self.rcon)
        self.assertEqual(FakeRcon.sent[-1], "spawnpoint lamo 12 70 -5 90 0")
        self.assertFalse(self.record.exists())

    def test_a_restore_puts_it_back_whether_or_not_a_backup_is_recorded(self):
        run.set_respawn(self.rcon, self.scene.start)
        self.assertFalse(run.CHANGES.exists())
        run.restore_world(self.rcon)
        self.assertEqual(run.read_respawn(self.rcon), run.Respawn(12, 70, -5, 90.0, 0.0))

    def test_inventory_recovery_blocks_generic_restore_and_new_arena_backup(self):
        inventory = self.record.with_name("inventory.json")
        inventory.write_text('{"inventory_ready": true}')
        run.CHANGES.write_text("{}")
        respawn = json.dumps(run.asdict(run.WORLD_SPAWN))
        self.record.write_text(respawn)
        with mock.patch.object(run, "INVENTORY_RECORD", inventory):
            for recover in (run.restore_world, run.save_world):
                with self.subTest(recover=recover.__name__):
                    with self.assertRaisesRegex(run.RunFailed, "inventory_check.py --restore"):
                        recover(self.rcon)
                    self.assertEqual(FakeRcon.sent, [])
                    self.assertEqual(inventory.read_text(), '{"inventory_ready": true}')
                    self.assertEqual(run.CHANGES.read_text(), "{}")
                    self.assertEqual(self.record.read_text(), respawn)

    def test_a_record_from_before_it_named_its_player_belongs_to_lamo(self):
        legacy = {key: value for key, value in run.asdict(run.WORLD_SPAWN).items() if key != "player"}
        self.record.write_text(json.dumps(legacy))
        run.restore_world(self.rcon)
        self.assertEqual(FakeRcon.sent[-1], run.WORLD_SPAWN.command())
        self.assertTrue(FakeRcon.sent[-1].startswith("spawnpoint lamo "))

    def test_a_restore_drops_what_a_run_left_on_the_floor_before_the_box_comes_back(self):
        run.save_world(self.rcon)
        FakeRcon.sent.clear()
        run.restore_world(self.rcon)
        kill = "kill @e[type=minecraft:item,x=880,y=76,z=90,dx=41,dy=9,dz=51]"
        self.assertIn(kill, FakeRcon.sent)
        self.assertLess(FakeRcon.sent.index(kill), next(i for i, c in enumerate(FakeRcon.sent) if c.startswith("clone")))

    def test_without_a_record_a_restore_sends_nothing(self):
        run.restore_world(self.rcon)
        self.assertEqual(FakeRcon.sent, [])

    def test_a_player_who_is_offline_keeps_the_record_until_it_can_take_the_spawnpoint(self):
        run.set_respawn(self.rcon, self.scene.start)
        FakeRcon.online = False
        with mock.patch.object(run.sys, "stderr"):
            run.restore_world(self.rcon)
        self.assertTrue(self.record.exists())
        FakeRcon.online = True
        run.restore_world(self.rcon)
        self.assertFalse(self.record.exists())
        self.assertEqual(FakeRcon.sent[-1], "spawnpoint lamo 12 70 -5 90 0")

    def test_a_reply_that_is_not_the_spawnpoint_is_an_error_not_no_spawnpoint(self):
        for reply in ("Unknown or incomplete command, see below for error", 'lamo has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: tilted}'):
            FakeRcon.respawn = reply
            with self.assertRaises(run.UnexpectedReply):
                run.set_respawn(self.rcon, self.scene.start)
            self.assertFalse(self.record.exists())
            self.assertEqual([c for c in FakeRcon.sent if c.startswith("spawnpoint")], [])

    def test_the_spawnpoint_is_read_one_field_at_a_time_because_the_server_shortens_the_compound(self):
        FakeRcon.respawn = self.ORIGINAL
        self.assertTrue(answer_respawn_query(self.ORIGINAL, "data get entity lamo respawn").endswith("..."))
        self.assertEqual(run.read_respawn(self.rcon), run.Respawn(12, 70, -5, 90.0, 0.0))
        self.assertEqual([c.rpartition(".")[2] for c in FakeRcon.sent], ["pos", "yaw", "pitch", "dimension"])

    def test_no_respawn_data_means_no_spawnpoint_and_the_record_holds_the_world_spawn(self):
        FakeRcon.respawn = ""
        run.set_respawn(self.rcon, self.scene.start)
        self.assertEqual(run.Respawn(**json.loads(self.record.read_text())), run.WORLD_SPAWN)

    def test_a_spawnpoint_the_server_does_not_take_is_an_error_and_the_record_stays(self):
        FakeRcon.refusal = "Unknown or incomplete command, see below for error"
        with self.assertRaises(run.UnexpectedReply):
            run.set_respawn(self.rcon, self.scene.start)
        with self.assertRaises(run.UnexpectedReply):
            run.restore_respawn(self.rcon)
        self.assertTrue(self.record.exists())
        FakeRcon.refusal = ""
        run.restore_respawn(self.rcon)
        self.assertFalse(self.record.exists())
        self.assertEqual(run.read_respawn(self.rcon), run.Respawn(12, 70, -5, 90.0, 0.0))

    def test_a_player_who_leaves_before_the_scene_spawnpoint_is_set_is_offline_and_the_record_stays(self):
        FakeRcon.online = False
        with self.assertRaises(run.PlayerOffline):
            run.set_respawn(self.rcon, self.scene.start)
        self.assertTrue(self.record.exists())

    def test_a_spawnpoint_in_another_dimension_comes_back_in_that_dimension(self):
        FakeRcon.respawn = 'lamo has the following entity data: {dimension: "minecraft:the_nether", forced: 1b, pitch: 0.0f, pos: [I; -3, 60, 7], yaw: 0.0f}'
        run.set_respawn(self.rcon, self.scene.start)
        run.restore_respawn(self.rcon)
        self.assertEqual(FakeRcon.sent[-1], "execute in minecraft:the_nether run spawnpoint lamo -3 60 7 0 0")
        self.assertEqual(run.read_respawn(self.rcon), run.Respawn(-3, 60, 7, 0.0, 0.0, "minecraft:the_nether"))

    def test_a_record_write_cut_short_leaves_the_old_record(self):
        run.set_respawn(self.rcon, self.scene.start)
        with mock.patch.object(run.os, "replace", side_effect=OSError("disk")), self.assertRaises(OSError):
            run.write_atomic(self.record, "{")
        self.assertEqual(run.Respawn(**json.loads(self.record.read_text())), run.Respawn(12, 70, -5, 90.0, 0.0))

    def test_a_failed_spawnpoint_restore_does_not_stop_the_box_restore_or_the_gamerule_reset(self):
        FakeRcon.respawn = self.ORIGINAL
        run.CHANGES.write_text(json.dumps({"box": run.BOX, "backup_dx": run.BACKUP_DX}))
        FakeRcon.refusal = ""
        run.set_respawn(self.rcon, self.scene.start)
        FakeRcon.refusal = "boom"
        with self.assertRaises(run.UnexpectedReply):
            run.restore_world(self.rcon)
        self.assertTrue(any(c.startswith("clone") for c in FakeRcon.sent))
        self.assertFalse(run.CHANGES.exists())

    def test_a_player_who_is_offline_cannot_have_its_spawnpoint_read(self):
        FakeRcon.respawn = "No entity was found"
        with self.assertRaises(run.PlayerOffline):
            run.set_respawn(self.rcon, self.scene.start)
        self.assertFalse(self.record.exists())


class ClaimStats(unittest.TestCase):
    def events(self, *claims_at: float) -> Path:
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: [p.unlink() for p in directory.iterdir()] and directory.rmdir())
        lines = [{"t": "2026-10-18T12:00:00Z", "kind": "boot"}]
        lines += [{"t": f"2026-10-18T12:00:{int(at):02d}.{int(round(at % 1 * 1000)):03d}Z", "kind": "claim", "text": "done"} for at in claims_at]
        path = directory / "events.jsonl"
        path.write_text("".join(json.dumps(line) + "\n" for line in lines))
        return path

    START = datetime(2026, 10, 18, 12, 0, 0, tzinfo=timezone.utc).timestamp()

    def stats(self, claims_at: tuple[float, ...], reached_at: float | None, outcome: str = "reached") -> dict:
        return run.claim_stats(self.events(*claims_at), self.START, reached_at, outcome)

    def test_the_first_claim_is_what_counts_and_it_is_in_seconds_after_the_start(self):
        stats = self.stats((12.5, 20.0), reached_at=10.0)
        self.assertEqual((stats["claimed"], stats["first_claim_s"], stats["claimed_before_reached"]), (True, 12.5, False))

    def test_a_claim_before_the_reach_time_is_early_even_when_a_later_claim_is_not(self):
        stats = self.stats((8.0, 30.0), reached_at=10.0)
        self.assertEqual((stats["first_claim_s"], stats["claimed_before_reached"]), (8.0, True))

    def test_a_claim_with_no_reach_is_early(self):
        self.assertTrue(self.stats((8.0,), reached_at=None)["claimed_before_reached"])

    def test_no_claim_is_not_claimed_and_not_early_whether_or_not_it_reached(self):
        for reached_at in (None, 10.0):
            stats = self.stats((), reached_at=reached_at, outcome="time")
            self.assertEqual((stats["claimed"], stats["first_claim_s"], stats["claimed_before_reached"]), (False, None, False))

    def test_without_an_events_file_the_outcome_line_says_whether_it_claimed_and_the_time_is_unknown(self):
        missing = Path(tempfile.mkdtemp()) / "events.jsonl"
        self.assertEqual(run.claim_stats(missing, self.START, 10.0, "reached"), {"claimed": True, "first_claim_s": None, "claimed_before_reached": None})
        self.assertEqual(run.claim_stats(missing, self.START, None, "reached")["claimed_before_reached"], True)
        self.assertEqual(run.claim_stats(missing, self.START, 10.0, "time"), {"claimed": False, "first_claim_s": None, "claimed_before_reached": False})


class Unreachable:
    def __init__(self):
        raise ConnectionRefusedError("rcon down")


class NoServer(unittest.TestCase):
    def test_an_unreachable_server_leaves_no_run_directory(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"), mock.patch.object(run, "ARENA_LOCK", Path(d) / "l"), mock.patch.object(run, "Rcon", Unreachable):
            with self.assertRaises(ConnectionRefusedError):
                run.run_scene(Scene.from_seed("gold", 0), "fake", 1.0, ["agent"])
            self.assertFalse((Path(d) / "runs").exists())


class ParseScene(unittest.TestCase):
    def test_a_name_is_seed_zero_and_family_colon_seed_is_that_seed(self):
        self.assertEqual(run.parse_scene("lava"), Scene.from_seed("lava", 0))
        self.assertEqual(run.parse_scene("cliff:7"), Scene.from_seed("cliff", 7))

    def test_run_ids_are_safe_for_a_directory_name(self):
        run_id = run.make_run_id(Scene.from_seed("cliff", 7), "my label/x")
        self.assertRegex(run_id, r"^\d{8}-\d{6}-cliff-7-my-label-x$")


if __name__ == "__main__":
    unittest.main()
