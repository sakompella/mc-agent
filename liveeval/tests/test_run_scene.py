import json
import sys
import time
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest import mock

from liveeval import run, server_telemetry
from liveeval.scene import Scene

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
SILENT_AGENT = "import sys; sys.exit(3)"
real_sleep = time.sleep


def short_sleep(seconds: float) -> None:
    real_sleep(min(seconds, 0.02))


class FakeRcon:
    """Answers the commands run_scene sends. The player stands at the scene's start the whole time."""

    sent: list[str] = []
    pos = "[900.5d, 77.0d, 101.5d]"

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def command(self, text):
        FakeRcon.sent.append(text)
        if text.startswith("data get entity lamo Pos"):
            return f"lamo has the following entity data: {FakeRcon.pos}"
        if text.startswith("data get entity lamo Fire"):
            return "lamo has the following entity data: -1s"
        return ""


class RunScene(unittest.TestCase):
    def run_it(self, agent_source: str, scene: Scene):
        FakeRcon.sent = []
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            agent = root / "agent.py"
            agent.write_text(agent_source)
            patches = [
                mock.patch.object(run, "RUNS_DIR", root / "runs"),
                mock.patch.object(run, "CHANGES", root / "changes.json"),
                mock.patch.object(run, "ARENA_LOCK", root / "arena.lock"),
                mock.patch.object(run, "Rcon", FakeRcon),
                mock.patch.object(run.time, "sleep", short_sleep),
                mock.patch.object(server_telemetry, "start_run", side_effect=server_telemetry.Unavailable("no plugin")),
            ]
            for p in patches:
                p.start()
            try:
                try:
                    result = run.run_scene(scene, "fake", 1.0, [sys.executable, str(agent)], context={"suite": "t", "layout": "x-1"})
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

    def test_an_agent_without_events_has_no_control_numbers(self):
        result, _, _ = self.run_it(AGENT, Scene.from_seed("gold", 0))
        self.assertEqual((result["stale_starts"], result["movement_held_s"], result["movement_held_share"]), (None, None, None))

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

    def test_a_missing_agent_program_is_a_failed_run(self):
        FakeRcon.sent = []
        with tempfile.TemporaryDirectory() as d, mock.patch.object(run, "RUNS_DIR", Path(d) / "runs"), mock.patch.object(run, "CHANGES", Path(d) / "c.json"), mock.patch.object(run, "ARENA_LOCK", Path(d) / "l"), mock.patch.object(run, "Rcon", FakeRcon), mock.patch.object(run.time, "sleep", short_sleep), mock.patch.object(server_telemetry, "start_run", side_effect=server_telemetry.Unavailable("x")):
            with self.assertRaises(run.RunFailed):
                run.run_scene(Scene.from_seed("gold", 0), "fake", 1.0, ["/no/such/agent"])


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
