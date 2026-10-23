import json
import os
import re
import shutil
import sys
import tempfile
import textwrap
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

from liveeval import area as area_file
from liveeval import compare, run, server_telemetry, session
from liveeval.session_score import tour_index
from liveeval.tests.fake_server import answer_respawn_query

real_sleep = time.sleep
SEED = 424242
AREA = area_file.parse(
    {
        "name": "t",
        "world_seed": SEED,
        "start": {"x": 1000.5, "y": 71.0, "z": 300.5, "yaw": 0},
        "waypoints": [
            {"x": 1012, "z": 300, "y": 70, "blocks": ["grass_block", "grass_block", "coarse_dirt", "grass_block"]},
            {"x": 1024, "z": 310, "y": 70, "blocks": ["stone", "andesite", "stone", "granite"]},
            {"x": 1030, "z": 324, "y": 71, "blocks": ["podzol"] * 4},
        ],
    }
)

AGENT = textwrap.dedent(
    """
    import json, os, sys, time
    argv = sys.argv[1:]
    log = argv[argv.index("--log") + 1]
    time.sleep(1.5)
    line = {"frame_age_ms": 50, "latency_ms": 900, "usage": None, "control": "forward", "timeout": False, "dropped_stale": False, "error": None, "refused": None}
    open(log, "w").write(json.dumps(line) + "\\n")
    open(os.environ["LAMO_RUN_DIR"] + "/argv.json", "w").write(json.dumps(argv))
    open(os.environ["LAMO_RUN_DIR"] + "/context.json", "w").write(os.environ["LAMO_RUN_CONTEXT"])
    print("outcome: time")
    """
)
CLAIMING_AGENT = AGENT.replace(
    'print("outcome: time")',
    textwrap.dedent(
        """
        import datetime
        now = lambda: datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "w").write("".join(json.dumps(e) + "\\n" for e in [{"t": now(), "kind": "boot"}, {"t": now(), "kind": "claim"}, {"t": now(), "kind": "claim"}]))
        print("outcome: time")
        """
    ),
).replace("time.sleep(1.5)", "time.sleep(0.8)")
WAITED_OUT_AGENT = AGENT.replace(
    'print("outcome: time")',
    'open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "w").write(json.dumps({"t": "x", "kind": "rate-limit-wait", "service": "mind", "status": 429}) + "\\n")\nprint("outcome: time")',
)
PAUSED_AGENT = AGENT.replace(
    "time.sleep(1.5)",
    textwrap.dedent(
        """
        events = open(os.environ["LAMO_RUN_DIR"] + "/events.jsonl", "a", buffering=1)
        events.write(json.dumps({"t": "x", "kind": "rate-limit-wait", "service": "mind", "status": 429}) + "\\n")
        time.sleep(0.6)
        events.write(json.dumps({"t": "x", "kind": "rate-limit-resume", "paused_ms": 600}) + "\\n")
        time.sleep(0.6)
        """
    ),
)
REFUSED_CALL_AGENT = AGENT.replace(
    'print("outcome: time")',
    'open(os.environ["LAMO_RUN_DIR"] + "/calls.jsonl", "w").write(json.dumps({"service": "mind", "error": {"why": "transport", "message": "HTTP 429: slow down"}}) + "\\n")\nprint("outcome: time")',
)
GAVE_UP_AGENT = AGENT.replace('print("outcome: time")', 'print("outcome: rate-limited")')
SILENT_AGENT = "import sys; sys.exit(3)"


def short_sleep(seconds: float) -> None:
    real_sleep(min(seconds, 0.02))


class FakeWorld:
    """The server as far as a session sees it: blocks, forceloads, the player's position. Also checks, at the moment a gold block is placed,
    that the record on disk already names the blocks it replaces."""

    def __init__(self, area, position, seed: int = SEED):
        self.blocks = {cell: name for w in area.waypoints for cell, name in zip(w.cells, w.blocks)}
        self.initial = dict(self.blocks)
        self.position, self.seed = position, seed
        self.sent: list[str] = []
        self.forceloaded: set[str] = set()
        self.gold_fills = 0
        self.frozen_in_record: list[bool | None] = []  # the record's "frozen" at each tick command
        self.respawn = 'lamo has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: 90.0f}'

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def golds(self) -> list[tuple[int, int, int]]:
        return [cell for cell, name in self.blocks.items() if name == "gold_block"]

    def gold_centre(self) -> tuple[float, float] | None:
        golds = self.golds()
        return (min(x for x, _, _ in golds) + 1.0, min(z for _, _, z in golds) + 1.0) if golds else None

    def command(self, text: str) -> str:
        self.sent.append(text)
        if text.startswith("tick "):
            self.frozen_in_record.append(json.loads(session.SESSION_CHANGES.read_text()).get("frozen"))
        words = text.split()
        if words[:3] == ["execute", "if", "block"]:
            x, y, z, block = int(words[3]), int(words[4]), int(words[5]), words[6].removeprefix("minecraft:")
            return "Test passed" if self.blocks.get((x, y, z), "air") == block else "Test failed"
        if words[0] == "fill":
            self.fill(*map(int, words[1:7]), words[7].removeprefix("minecraft:"), words[9].removeprefix("minecraft:") if len(words) > 9 else None)
            return "Successfully filled"
        if words[0] == "forceload":
            (self.forceloaded.add if words[1] == "add" else self.forceloaded.discard)(" ".join(words[2:]))
            return "ok"
        if text == "seed":
            return f"Seed: [{self.seed}]"
        if text.startswith("data get entity lamo Pos"):
            x, y, z = self.position(self)
            return f"lamo has the following entity data: [{x:.1f}d, {y:.1f}d, {z:.1f}d]"
        if text.startswith("data get entity lamo Fire"):
            return "lamo has the following entity data: -1s"
        if text.startswith("scoreboard players get"):
            return "Can't get value of deaths for lamo; none is set"
        if text.startswith("data get entity lamo respawn"):
            return answer_respawn_query(self.respawn, text)
        if words[:2] == ["spawnpoint", "lamo"]:
            x, y, z, yaw, pitch = words[2:]
            self.respawn = f'lamo has the following entity data: {{dimension: "minecraft:overworld", forced: 1b, pitch: {float(pitch)}f, pos: [I; {x}, {y}, {z}], yaw: {float(yaw)}f}}'
            return f"Set spawn point to {x}, {y}, {z} [{yaw}] in minecraft:overworld for lamo"
        return ""

    def fill(self, x1, y1, z1, x2, y2, z2, name, only):
        cells = [(x, y, z) for x in range(x1, x2 + 1) for y in range(y1, y2 + 1) for z in range(z1, z2 + 1)]
        if name == "gold_block":
            record = json.loads(session.SESSION_CHANGES.read_text())
            assert record["placed"] is not None, "gold placed with no record of what it replaces"
            assert sorted(record["placed"]["cells"]) == sorted([x, y, z, self.blocks[(x, y, z)]] for x, y, z in cells), "the record differs from the blocks replaced"
            self.gold_fills += 1
        for cell in cells:
            if only is None or self.blocks.get(cell, "air") == only:
                self.blocks[cell] = name


class Connection:
    """A connection to `world`. One that `drops_after_freeze` fails every command after its `tick freeze`, as a dropped connection does."""

    def __init__(self, world: FakeWorld, drops_after_freeze: bool = False):
        self.world, self.drops, self.dropped = world, drops_after_freeze, False

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def command(self, text: str) -> str:
        if self.dropped:
            raise ConnectionResetError("connection reset by peer")
        self.dropped = self.drops and text == "tick freeze"
        return self.world.command(text)


def at_target(world: FakeWorld) -> tuple[float, float, float]:
    centre = world.gold_centre()
    return (centre[0], 71.0, centre[1]) if centre else (1000.5, 71.0, 300.5)


def far_away(world: FakeWorld) -> tuple[float, float, float]:
    return 1500.5, 71.0, 300.5


class SessionCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "agent.py").write_text(AGENT)
        self.addCleanup(self.tmp.cleanup)
        self.patches = [
            mock.patch.object(run, "RUNS_DIR", self.root / "runs"),
            mock.patch.object(run, "ARENA_LOCK", self.root / "arena.lock"),
            mock.patch.object(session, "SESSION_CHANGES", self.root / "changes.json"),
            mock.patch.object(run, "RESPAWN_RECORD", self.root / "respawn.json"),
            mock.patch.object(run.time, "sleep", short_sleep),
            mock.patch.object(server_telemetry, "start_run", side_effect=server_telemetry.Unavailable("no plugin")),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def play(self, world: FakeWorld, agent_source: str = AGENT, seconds: float = 1.5, arm: compare.Arm | None = None, area=AREA, announce_reach: bool = False) -> dict:
        (self.root / "agent.py").write_text(agent_source)
        init = self.root / "init.txt"
        init.write_text("walk to the gold")
        arm = arm or compare.Arm("fake", (sys.executable, str(self.root / "agent.py")), ("--mode", "cruise"))
        with mock.patch.object(run, "Rcon", lambda: world):
            return session.run_session(area, arm, seconds, init, announce_reach=announce_reach)

    def run_dir(self) -> Path:
        (only,) = (self.root / "runs").iterdir()
        return only

    def assertWorldRestored(self, world: FakeWorld):
        self.assertEqual(world.blocks, world.initial)
        self.assertEqual(world.forceloaded, set())
        self.assertFalse(session.SESSION_CHANGES.exists(), "the record is cleared once the blocks are back")


class FullSession(SessionCase):
    def test_walking_onto_each_target_swaps_it_and_every_block_is_back_at_the_end(self):
        world = FakeWorld(AREA, at_target)
        result = self.play(world)
        self.assertWorldRestored(world)
        self.assertGreaterEqual(result["targets_reached"], 5)
        self.assertEqual(result["targets_placed"], world.gold_fills)
        rows = [json.loads(line) for line in (self.run_dir() / "targets.jsonl").read_text().splitlines()]
        self.assertEqual(len(rows), result["targets_placed"])
        self.assertEqual([r["waypoint"] for r in rows], [tour_index(i, 3) for i in range(len(rows))], "forward through the list, then back")
        self.assertTrue(all(r["reached_wall"] is not None for r in rows[:-1]) and rows[-1]["reached_wall"] is None)
        self.assertEqual(rows[1]["cells"][0], [1024, 70, 310])

    def test_announce_reach_tells_the_player_once_per_reach_and_is_off_by_default(self):
        for announce in (False, True):
            world = FakeWorld(AREA, at_target)
            result = self.play(world, announce_reach=announce)
            told = [text for text in world.sent if text.startswith("tellraw ")]
            self.assertEqual(len(told), result["targets_reached"] if announce else 0)
            self.assertEqual(result["announce_reach"], announce)
            self.assertTrue(all(session.REACH_NOTICE in text for text in told))
            if announce:
                fills = [i for i, text in enumerate(world.sent) if text.startswith("fill ") and text.split()[7:] == ["minecraft:gold_block"]]
                tells = [i for i, text in enumerate(world.sent) if text.startswith("tellraw ")]
                self.assertTrue(all(fills[n] < tell < fills[n + 1] for n, tell in enumerate(tells)), "each line comes after its target and before the next one")
            shutil.rmtree(self.root / "runs")

    def test_the_result_names_the_arm_the_area_and_the_scores_and_is_on_disk(self):
        world = FakeWorld(AREA, at_target)
        result = self.play(world)
        self.assertEqual(json.loads((self.run_dir() / "result.json").read_text()), result)
        self.assertEqual((result["label"], result["mode"], result["area"], result["area_digest"], result["seconds"]), ("fake", "cruise", "t", AREA.digest, 1.5))
        self.assertEqual((result["score_source"], result["server"]["status"], result["outcome"], result["deaths"]), ("rcon", "off: no plugin", "time", 0))
        for key in ("targets_per_10min", "time_to_target_median_s", "longest_without_reach_s", "stuck_spans", "falls", "claims", "gate", "timings", "steps"):
            self.assertIn(key, result)
        self.assertEqual((result["lava_entries"], result["fluid_s"], result["damage_by_cause"]), (None, None, None), "the sampler cannot see these")
        self.assertEqual(result["claims"]["count"], 0)

    def test_a_session_with_a_refused_call_or_ended_as_rate_limited_says_so_and_cannot_pass_and_one_whose_waits_resumed_is_valid(self):
        for agent, calls, status in ((AGENT, 0, "ok"), (WAITED_OUT_AGENT, 0, "ok"), (REFUSED_CALL_AGENT, 1, "rate-limited"), (GAVE_UP_AGENT, 0, "rate-limited")):
            with self.subTest(status=status, calls=calls):
                result = self.play(FakeWorld(AREA, at_target), agent)
                self.assertEqual((result["rate_limited_calls"], result["status"]), (calls, status))
                if status == "rate-limited":
                    self.assertFalse(result["gate"]["complete"])
                shutil.rmtree(self.root / "runs")

    def test_the_game_is_frozen_while_the_agent_waits_out_a_rate_limit_and_the_record_says_so_meanwhile(self):
        world = FakeWorld(AREA, at_target)
        result = self.play(world, PAUSED_AGENT)
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertEqual(world.frozen_in_record, [True, True])
        self.assertAlmostEqual(result["paused_s"], 0.6, delta=0.3)
        self.assertEqual(result["status"], "ok", "waits that all resumed leave the run valid")
        self.assertWorldRestored(world)

    def test_a_session_whose_connection_drops_while_the_game_is_frozen_unfreezes_it_and_restores_the_world_over_a_new_one(self):
        world = FakeWorld(AREA, at_target)
        (self.root / "agent.py").write_text(PAUSED_AGENT)
        (self.root / "init.txt").write_text("walk to the gold")
        connections = iter([Connection(world, drops_after_freeze=True)])
        with mock.patch.object(run, "Rcon", lambda: next(connections, None) or Connection(world)), self.assertRaises(ConnectionResetError):
            session.run_session(AREA, compare.Arm("fake", (sys.executable, str(self.root / "agent.py")), ()), 1.5, self.root / "init.txt")
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertWorldRestored(world)

    def test_the_agent_is_started_as_an_open_session_with_the_arms_flags_and_a_run_directory(self):
        self.play(FakeWorld(AREA, at_target))
        argv = json.loads((self.run_dir() / "argv.json").read_text())
        self.assertEqual(argv[:2], ["--session", "--init"])
        self.assertEqual(argv[argv.index("--seconds") + 1], "1.5")
        self.assertEqual(argv[argv.index("--log") + 1], str(self.run_dir() / "steps.jsonl"))
        self.assertEqual(argv[-2:], ["--mode", "cruise"])
        context = json.loads((self.run_dir() / "context.json").read_text())
        self.assertEqual((context["session"], context["area"], context["label"]), (True, "t", "fake"))

    def test_a_named_sets_session_drives_its_bridge_and_says_which_set_it_ran_on(self):
        named = run.site_env.Set("lamo_b", {}, "lamo_b", "http://127.0.0.1:8767", Path("/t/b.token"))
        with mock.patch.object(run, "SET", named):
            result = self.play(FakeWorld(AREA, at_target))
        argv = json.loads((self.run_dir() / "argv.json").read_text())
        self.assertEqual(argv[argv.index("--log") + 2 :], ["--bridge-url", "http://127.0.0.1:8767", "--bridge-token-file", "/t/b.token", "--mode", "cruise"])
        self.assertEqual(result["set"], "lamo_b")

    def test_nothing_that_says_where_a_target_is_reaches_the_agents_flags_environment_or_opening_text(self):
        self.play(FakeWorld(AREA, at_target))
        argv = json.loads((self.run_dir() / "argv.json").read_text())
        flags = [a for a in argv if not a.startswith("/")]  # the run directory and the log are paths, and carry a timestamp
        seen = flags + [(self.run_dir() / "context.json").read_text(), session.DEFAULT_INIT.read_text()]
        numbers = {int(n) for text in seen for n in re.findall(r"-?\d+", text)}
        coordinates = {AREA.start.x, AREA.start.z, *AREA.box} | {v for w in AREA.waypoints for v in (w.x, w.z, w.x + 1, w.z + 1, *w.centre)}
        self.assertFalse({int(c) for c in coordinates} & numbers, "a coordinate of the area is in what the agent is given")

    def test_the_world_is_set_to_noon_clear_and_peaceful_before_and_after(self):
        world = FakeWorld(AREA, far_away)
        self.play(world)
        for command in session.WORLD_SETTINGS:
            self.assertEqual(world.sent.count(command), 2, command)
        self.assertEqual(world.sent[-1], "scoreboard objectives remove deaths")

    def test_a_death_respawns_at_the_areas_start_and_the_spawnpoint_it_had_comes_back(self):
        world = FakeWorld(AREA, at_target)
        self.play(world)
        start = AREA.start
        spawnpoints = [c for c in world.sent if c.startswith("spawnpoint")]
        self.assertEqual(spawnpoints, [f"spawnpoint lamo {int(start.x)} {int(start.y)} {int(start.z)} {start.yaw} {start.pitch}", "spawnpoint lamo 12 70 -5 90 0"])
        self.assertFalse(run.RESPAWN_RECORD.exists())

    def test_a_player_who_never_arrives_has_one_target_shown_and_fails_the_pace_gate(self):
        world = FakeWorld(AREA, far_away)
        result = self.play(world)
        self.assertWorldRestored(world)
        self.assertEqual((result["targets_placed"], result["targets_reached"]), (1, 0))
        self.assertEqual(result["gate"]["passed"], False)
        self.assertTrue(result["gate"]["no_death"])

    def test_positions_and_the_target_log_are_written_as_the_session_runs(self):
        world = FakeWorld(AREA, at_target)
        self.play(world)
        header, *rows = [json.loads(line) for line in (self.run_dir() / "positions.jsonl").read_text().splitlines()]
        self.assertIn("started_wall", header)
        self.assertTrue(rows and set(rows[0]) == {"t", "x", "y", "z"})

    def test_the_agents_claims_are_counted_and_none_is_near_a_target_the_player_never_approached(self):
        result = self.play(FakeWorld(AREA, far_away), CLAIMING_AGENT, seconds=0.8)
        self.assertEqual(result["claims"], {"count": 2, "within_2_5": 0, "within_3_5": 0})


class WorldSafety(SessionCase):
    def test_a_surveyed_block_that_changed_stops_the_session_before_anything_is_placed(self):
        world = FakeWorld(AREA, at_target)
        world.blocks[(1024, 70, 310)] = "coarse_dirt"
        world.initial = dict(world.blocks)
        with self.assertRaisesRegex(session.WorldMismatch, "1 surveyed blocks differ"):
            self.play(world)
        self.assertEqual(world.gold_fills, 0)
        self.assertWorldRestored(world)

    def test_another_worlds_seed_stops_the_session_before_anything_is_placed(self):
        world = FakeWorld(AREA, at_target, seed=7)
        with self.assertRaisesRegex(session.WorldMismatch, "seed"):
            self.play(world)
        self.assertEqual(world.gold_fills, 0)
        self.assertWorldRestored(world)

    def test_the_record_exists_before_the_forceload_and_every_gold_block(self):
        world = FakeWorld(AREA, at_target)
        seen = []
        original = world.command

        def spying(text):
            if text.startswith("forceload add"):
                seen.append(session.SESSION_CHANGES.exists())
            return original(text)

        world.command = spying
        self.play(world)
        self.assertTrue(seen and all(seen))
        self.assertGreater(world.gold_fills, 0, "FakeWorld.fill checked the record at each one")

    def test_an_error_during_the_session_still_puts_every_block_back(self):
        calls = []

        def drops_out(world):
            calls.append(1)
            if len(calls) > 3:
                raise run.PlayerOffline("gone")
            return at_target(world)

        world = FakeWorld(AREA, drops_out)
        with self.assertRaises(run.PlayerOffline):
            self.play(world)
        self.assertWorldRestored(world)

    def test_an_error_during_the_session_still_puts_the_spawnpoint_back(self):
        def drops_out(world):
            raise run.PlayerOffline("gone")

        world = FakeWorld(AREA, drops_out)
        with self.assertRaises(run.PlayerOffline):
            self.play(world)
        self.assertEqual(run.read_respawn(world), run.Respawn(12, 70, -5, 90.0, 0.0))
        self.assertFalse(run.RESPAWN_RECORD.exists())

    def test_the_spawnpoint_is_recorded_before_the_session_moves_it(self):
        world = FakeWorld(AREA, at_target)
        seen = []
        original = world.command

        def spying(text):
            if text.startswith("spawnpoint"):
                seen.append(run.RESPAWN_RECORD.exists())
            return original(text)

        world.command = spying
        self.play(world)
        self.assertEqual(seen, [True, True])

    def test_a_session_that_the_agent_never_started_puts_the_blocks_back_and_raises(self):
        world = FakeWorld(AREA, at_target)
        bad = compare.Arm("x", ("/nonexistent/agent",), ())
        with self.assertRaises(run.RunFailed):
            self.play(world, arm=bad)
        self.assertWorldRestored(world)

    def test_an_agent_that_leaves_no_outcome_raises_after_writing_the_result(self):
        world = FakeWorld(AREA, at_target)
        with self.assertRaises(run.RunFailed):
            self.play(world, SILENT_AGENT)
        self.assertWorldRestored(world)
        result = json.loads((self.run_dir() / "result.json").read_text())
        self.assertIsNone(result["outcome"])
        self.assertIn("no outcome line", result["failure"])
        self.assertFalse(result["gate"]["complete"])
        self.assertFalse(result["gate"]["passed"])

    def test_a_dead_sessions_gold_block_is_put_back_by_the_next_session(self):
        world = FakeWorld(AREA, far_away)
        waypoint = AREA.waypoints[1]
        for cell in waypoint.cells:
            world.blocks[cell] = "gold_block"
        session.write_record({"area": "t", "box": list(AREA.box), "placed": {"waypoint": 1, "cells": [[*cell, name] for cell, name in zip(waypoint.cells, waypoint.blocks)]}})
        self.play(world)
        self.assertWorldRestored(world)


class MidSessionChange(SessionCase):
    def sheep_at_second_waypoint(self, world: FakeWorld, regrow_at_release: bool = False):
        """Once the first gold block is up, the second waypoint's first block changes, as if a sheep had eaten it."""
        cell = AREA.waypoints[1].cells[0]
        original = world.position
        changed = []

        def position(w: FakeWorld):
            if w.golds() and not changed:
                w.blocks[cell] = "coarse_dirt"
                changed.append(1)
            return original(w)

        world.position = position
        if regrow_at_release:
            command = world.command

            def releasing(text):
                if text.startswith("forceload remove") and changed:
                    world.blocks[cell] = world.initial[cell]
                return command(text)

            world.command = releasing
        return cell

    def test_the_session_ends_scored_up_to_then_with_the_world_restored(self):
        world = FakeWorld(AREA, at_target)
        cell = self.sheep_at_second_waypoint(world)
        result = self.play(world)
        self.assertEqual(result["status"], "world-changed")
        self.assertIn("no longer", result["failure"])
        self.assertEqual((result["targets_placed"], result["targets_reached"], result["outcome"]), (1, 1, None))
        self.assertEqual((result["gate"]["complete"], result["gate"]["passed"]), (False, False))
        self.assertEqual(json.loads((self.run_dir() / "result.json").read_text()), result)
        world.initial[cell] = "coarse_dirt"  # the change is not ours to undo
        self.assertWorldRestored(world)

    def test_the_agent_is_stopped_when_the_session_ends_early(self):
        world = FakeWorld(AREA, at_target)
        self.sheep_at_second_waypoint(world)
        started = time.monotonic()
        self.play(world, seconds=30)
        self.assertLess(time.monotonic() - started, 20, "the agent's 1.5 s run was not waited for, let alone 30 s")

    def run_main(self, world: FakeWorld, arms: int) -> list[dict]:
        area_path = self.root / "area.json"
        area_file.save(AREA, area_path)
        arm_paths = []
        for n in range(arms):
            arm = self.root / f"arm{n}.json"
            arm.write_text(json.dumps({"label": f"arm{n}", "agent_cmd": f"{sys.executable} {self.root / 'agent.py'}"}))
            arm_paths.append(str(arm))
        with mock.patch.object(run, "Rcon", lambda: world), mock.patch.object(run, "wait_for_models") as preflight, redirect_stdout(StringIO()) as out:
            session.main(["--area", str(area_path), "--seconds", "1.5", "--arm", *arm_paths])
        self.assertEqual([call.args[0] for call in preflight.call_args_list], [(sys.executable, str(self.root / "agent.py"))] * arms, "each arm's models are asked before its session")
        return [json.loads(line) for line in out.getvalue().splitlines()]

    def test_the_arm_list_goes_on_after_a_cleanly_restored_world_change(self):
        world = FakeWorld(AREA, at_target)
        self.sheep_at_second_waypoint(world, regrow_at_release=True)
        first, second = self.run_main(world, 2)
        self.assertEqual((first["label"], first["status"], second["label"], second["status"]), ("arm0", "world-changed", "arm1", "ok"))
        self.assertWorldRestored(world)

    def test_the_arm_list_stops_when_the_record_is_still_there(self):
        world = FakeWorld(AREA, far_away)
        leave_record = lambda *a, **k: (session.write_record({"area": "t", "box": [0, 0, 1, 1], "placed": None}), {"status": "ok"})[1]  # noqa: E731
        with mock.patch.object(session, "run_session", leave_record), self.assertRaisesRegex(SystemExit, "restore"):
            self.run_main(world, 2)


class Restore(SessionCase):
    def dead_session(self) -> FakeWorld:
        world = FakeWorld(AREA, far_away)
        waypoint = AREA.waypoints[0]
        for cell in waypoint.cells:
            world.blocks[cell] = "gold_block"
        world.forceloaded.add(session.box_args(AREA.box))
        session.write_record({"area": "t", "box": list(AREA.box), "placed": {"waypoint": 0, "cells": [[*cell, name] for cell, name in zip(waypoint.cells, waypoint.blocks)]}})
        return world

    def test_restore_puts_the_names_back_and_releases_the_forceload(self):
        world = self.dead_session()
        session.restore_session(world)
        self.assertWorldRestored(world)

    def test_restore_puts_the_spawnpoint_back_that_a_crashed_session_had_moved(self):
        world = self.dead_session()
        run.set_respawn(world, AREA.start)
        self.assertEqual(run.read_respawn(world), run.Respawn(1000, 71, 300, 0, 5))
        session.restore_session(world)
        self.assertEqual(run.read_respawn(world), run.Respawn(12, 70, -5, 90.0, 0.0))
        self.assertFalse(run.RESPAWN_RECORD.exists())

    def test_restore_unfreezes_a_game_a_crashed_session_left_frozen(self):
        world = self.dead_session()
        session.mark_frozen(session.read_record(), True)
        session.restore_session(world)
        self.assertEqual(world.sent[0], "tick unfreeze")
        self.assertWorldRestored(world)

    def test_restoring_again_changes_nothing_and_sends_nothing(self):
        world = self.dead_session()
        session.restore_session(world)
        sent = len(world.sent)
        session.restore_session(world)
        self.assertEqual(len(world.sent), sent)

    def test_a_crash_after_the_blocks_were_back_but_before_the_record_was_cleared_is_harmless(self):
        world = self.dead_session()
        record = session.read_record()
        session.restore_session(world)
        session.write_record(record)  # as if the process died before clearing it
        world.forceloaded.add(session.box_args(AREA.box))
        session.restore_session(world)
        self.assertWorldRestored(world)

    def test_a_block_that_someone_else_changed_is_left_alone_and_the_record_still_clears(self):
        world = self.dead_session()
        world.blocks[AREA.waypoints[0].cells[1]] = "oak_planks"
        with redirect_stderr(StringIO()) as notice:
            session.restore_session(world)
        self.assertEqual(world.blocks[AREA.waypoints[0].cells[1]], "oak_planks")
        self.assertEqual([world.blocks[c] for c in AREA.waypoints[0].cells if c != AREA.waypoints[0].cells[1]], [n for c, n in zip(AREA.waypoints[0].cells, AREA.waypoints[0].blocks) if c != AREA.waypoints[0].cells[1]])
        self.assertIn("left as it is", notice.getvalue())
        self.assertFalse(session.SESSION_CHANGES.exists())

    def test_a_block_that_does_not_take_its_name_keeps_the_record(self):
        world = self.dead_session()

        class Stubborn(FakeWorld):
            def fill(self, *args):
                return None

        world.__class__ = Stubborn
        with self.assertRaises(session.RestoreFailed):
            session.restore_session(world)
        self.assertTrue(session.SESSION_CHANGES.exists())

    def test_without_a_record_restore_touches_nothing(self):
        world = FakeWorld(AREA, far_away)
        session.restore_session(world)
        self.assertEqual(world.sent, [])

    def test_the_restore_command_takes_the_arena_lock_and_restores(self):
        world = self.dead_session()
        with mock.patch.object(run, "Rcon", lambda: world):
            session.main(["restore"])
        self.assertWorldRestored(world)

    def test_a_record_write_cut_short_leaves_the_old_record(self):
        session.write_record({"area": "old", "box": [0, 0, 1, 1], "placed": None})
        with mock.patch.object(run.os, "replace", side_effect=OSError("disk")), self.assertRaises(OSError):
            session.write_record({"area": "new", "box": [0, 0, 1, 1], "placed": None})
        self.assertEqual(session.read_record()["area"], "old")


class ServerScoring(SessionCase):
    def ticks_text(self, run_id: str) -> str:
        header = json.loads((self.run_dir() / "positions.jsonl").read_text().splitlines()[0])
        start_ms = int(header["started_wall"] * 1000) + 100
        drop = [71.0 - 0.1 * i * i for i in range(1, 9)]  # about 6 blocks, strictly descending
        events = []
        for i in range(200):
            y = 71.0 if i < 80 else (drop[i - 80] if i - 80 < len(drop) else drop[-1])
            events.append({"tick": i, "ms": start_ms + i * 50, "player": "lamo", "type": "tick", "x": 1000.5, "y": y, "z": 300.5, "in_lava": False, "in_water": 10 <= i < 50})
        events.append({"tick": 150, "ms": start_ms + 150 * 50, "player": "lamo", "type": "death", "cause": "FALL"})
        events.append({"tick": 140, "ms": start_ms + 140 * 50, "player": "someone", "type": "death", "cause": "LAVA"})
        return "".join(json.dumps(e) + "\n" for e in events)

    def test_with_the_plugin_the_run_is_scored_from_server_ticks(self):
        world = FakeWorld(AREA, far_away)
        clock = server_telemetry.ClockOffset(0.0, 1.0)
        with (
            mock.patch.object(server_telemetry, "start_run", side_effect=None, return_value=server_telemetry.ServerRun("rid", clock)),
            mock.patch.object(server_telemetry, "stop_run", return_value={"ok": True, "dropped": 0, "capture": {}}),
            mock.patch.object(server_telemetry, "fetch_events", side_effect=self.ticks_text),
        ):
            result = self.play(world)
        self.assertEqual((result["score_source"], result["server"]["status"]), ("server", "ok"))
        self.assertEqual((result["deaths"], result["falls"], result["lava_entries"]), (1, 1, 0))
        self.assertAlmostEqual(result["fluid_s"], 2.0, delta=0.1)
        self.assertTrue((self.run_dir() / "server.jsonl").exists())
        self.assertWorldRestored(world)

    def test_a_failed_fetch_falls_back_to_the_sampler_and_says_so(self):
        world = FakeWorld(AREA, far_away)
        clock = server_telemetry.ClockOffset(0.0, 1.0)
        with (
            mock.patch.object(server_telemetry, "start_run", side_effect=None, return_value=server_telemetry.ServerRun("rid", clock)),
            mock.patch.object(server_telemetry, "stop_run", return_value={"ok": True, "dropped": 0, "capture": {}}),
            mock.patch.object(server_telemetry, "fetch_events", side_effect=server_telemetry.Unavailable("ssh down")),
        ):
            result = self.play(world)
        self.assertEqual(result["score_source"], "rcon")
        self.assertIn("fetch failed", result["server"]["status"])


class SessionValidity(unittest.TestCase):
    def test_only_a_full_normal_server_scored_session_can_pass(self):
        cases = [
            (600.0, "time", "ok", None, True),
            (599.99, "time", "ok", None, False),
            (600.0, "stopped", "ok", None, False),
            (600.0, "time", "off: no plugin", None, False),
            (600.0, "time", "ok", "world changed", False),
        ]
        for elapsed, outcome, server_status, failure, expected in cases:
            with self.subTest(elapsed=elapsed, outcome=outcome, server_status=server_status, failure=failure), tempfile.TemporaryDirectory() as directory:
                run_dir = Path(directory)
                tour = session.Tour(AREA, {}, run_dir / "targets.jsonl")
                played = session.Played("validity", run_dir, tour, started_wall=1000.0, end_wall=1000.0 + elapsed,
                    server_run=server_telemetry.ServerRun("rid", server_telemetry.ClockOffset(0.0, 1.0)), failure=failure)
                arm = compare.Arm("fake", ("fake",), ())
                with (
                    mock.patch.object(session, "fetch_server", return_value=(server_status, [])),
                    mock.patch.object(server_telemetry, "summarize_player", return_value={"deaths": 0, "clock_offset_s": 0, "clock_rtt_ms": 1, "death_causes": [], "damage_taken": 0, "samples": 100}),
                    mock.patch.object(session, "target_stats", return_value={"targets_per_10min": 4.0}),
                    mock.patch.object(run, "agent_outcome_line", return_value=outcome),
                    mock.patch.object(run, "index_run"),
                ):
                    result = session.finish(AREA, arm, 600.0, played)
                self.assertEqual(result["gate"]["passed"], expected)
                self.assertEqual(result["gate"]["complete"], expected)
                self.assertEqual(json.loads((run_dir / "result.json").read_text())["gate"], result["gate"])


class Cli(unittest.TestCase):
    def test_an_arm_file_and_the_single_arm_flags_do_not_mix(self):
        args = mock.Mock(arm=[Path("a.json")], label="x", agent_args=None, agent_cmd=None)
        with self.assertRaises(SystemExit):
            session.arms_of(args)

    def test_the_flags_make_one_arm_labelled_custom_for_another_agent(self):
        args = mock.Mock(arm=None, label=None, agent_args="--mode careful", agent_cmd="python other.py")
        (arm,) = session.arms_of(args)
        self.assertEqual((arm.label, arm.agent_cmd, arm.agent_args), ("custom", ("python", "other.py"), ("--mode", "careful")))

    def test_the_default_agent_is_the_async_agent(self):
        (arm,) = session.arms_of(mock.Mock(arm=None, label=None, agent_args=None, agent_cmd=None))
        self.assertEqual((arm.label, list(arm.agent_cmd)), (run.DEFAULT_LABEL, run.DEFAULT_AGENT_CMD))

    def test_the_repository_arm_files_load_as_session_arms(self):
        for path in sorted((run.ROOT / "liveeval" / "arms").glob("*.json")):
            self.assertTrue(compare.load_arm(path).label)

    def test_the_mode_comes_from_the_agent_flags(self):
        self.assertEqual(session.mode_of(["--height-grid", "--mode", "cruise"]), "cruise")
        self.assertIsNone(session.mode_of(["--height-grid"]))
        self.assertIsNone(session.mode_of(["--mode"]))

    def test_the_opening_message_is_short_and_has_no_owner_or_assistant_framing(self):
        text = session.DEFAULT_INIT.read_text()
        self.assertLess(len(text), 400)
        for word in ("owner", "assistant", "user"):
            self.assertNotIn(word, text.lower())
        self.assertTrue(os.path.exists(session.DEFAULT_INIT))


if __name__ == "__main__":
    unittest.main()
