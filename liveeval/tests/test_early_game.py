import argparse
import io
import json
import os
import re
import signal
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from collections.abc import Callable
from dataclasses import dataclass, replace
from pathlib import Path
from unittest import mock

from liveeval import client_options, early_game, interventions, programming_agent, run, run_record
from liveeval.early_game import TASKS, Human
from liveeval.scene import ARENA_BOX, Scene
from liveeval.tests.fake_bridge import FakeBridge, client_answers
from liveeval.tests.fake_server import answer_respawn_query, answer_world_copy

HUMAN = "human_a"
SCENE = Scene.from_seed("early_game", 1)
T0 = early_game.SETTLE_S  # the fake clock's reading when the contestant starts
ROOT_ADVANCEMENT, STONE_AGE, UPGRADE = "minecraft:story/root", "minecraft:story/mine_stone", "minecraft:story/upgrade_tools"
ORIGINAL_SPAWN = 'human_a has the following entity data: {dimension: "minecraft:overworld", forced: 1b, pitch: 0.0f, pos: [I; 12, 70, -5], yaw: 90.0f}'
real_sleep = time.sleep


class FakeClock:
    def __init__(self, real_pause: float = 0.0):
        self.at, self.real_pause = 0.0, real_pause

    def now(self) -> float:
        return self.at

    def sleep(self, seconds: float) -> None:
        self.at += seconds
        real_sleep(self.real_pause)


class FakeWorld:
    """The server as `run_task` sees it: one player with an inventory and advancements, changed by `events` as the fake clock passes their
    times. It starts dirty, with a crafting table and its advancement from an earlier game, which a run must clear."""

    def __init__(self, clock: FakeClock, events: list[tuple[float, Callable[["FakeWorld"], None]]] = (), player: str = HUMAN, revoke_works: bool = True, whitelisted: tuple[str, ...] = (), joins_at: float = 0.0, leaves_at: float = float("inf")):
        self.clock, self.events, self.player, self.revoke_works = clock, sorted(events, key=lambda e: e[0]), player, revoke_works
        self.whitelist, self.joins_at, self.leaves_at = list(whitelisted), joins_at, leaves_at
        self.inventory: dict[str, int] = {"minecraft:crafting_table": 1, "minecraft:dirt": 9}
        self.advancements = {ROOT_ADVANCEMENT}
        self.respawn = ORIGINAL_SPAWN.replace(HUMAN, player)
        self.position = (900.5, 77.0, 101.5)
        self.sent: list[str] = []
        self.immediate_respawn = False
        self.deaths: list[bool] = []  # at each death, whether immediate_respawn skipped the death screen

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def give(self, item: str, count: int = 1) -> None:
        self.inventory[item] = self.inventory.get(item, 0) + count

    def take(self, item: str, count: int = 1) -> None:
        self.inventory[item] -= count
        if not self.inventory[item]:
            del self.inventory[item]

    def count(self, item: str) -> int:
        suffix = {"#minecraft:logs": "_log", "#minecraft:planks": "_planks"}.get(item)
        return sum(n for name, n in self.inventory.items() if (name.endswith(suffix) if suffix else name == item))

    def command(self, text: str) -> str:
        self.sent.append(text)
        for event in [e for e in self.events if e[0] <= self.clock.at]:
            self.events.remove(event)
            event[1](self)
        words = text.split()
        if text == "whitelist list":
            return f"There are {len(self.whitelist)} whitelisted players: {', '.join(self.whitelist)}" if self.whitelist else "There are no whitelisted players"
        if words[0] == "whitelist":
            (self.whitelist.append if words[1] == "add" else self.whitelist.remove)(words[2])
            return f"{words[1]} {words[2]}"
        if text.startswith("execute if entity @a[name=") and "advancements" not in text:
            online = text == f"execute if entity @a[name={self.player}]" and self.joins_at <= self.clock.at < self.leaves_at
            return "Test passed. Count: 1" if online else "Test failed"
        if self.clock.at >= self.leaves_at and self.player in words:
            return "No entity was found" if words[0] == "data" else "No player was found"
        if words[0] in ("clear", "gamemode", "advancement", "tp", "effect") and self.player not in words:
            return "No player was found"
        if text.startswith("clear "):
            if len(words) == 2:
                self.inventory.clear()
                return f"Removed 11 item(s) from player {self.player}"
            found = self.count(words[2])
            return f"Found {found} matching item(s) on player {self.player}" if found else f"No items were found on player {self.player}"
        if text.startswith("advancement revoke"):
            if self.revoke_works:
                self.advancements.clear()
            return f"Revoked {len(self.advancements)} advancements from {self.player}"
        if text.startswith("execute if entity"):
            match = re.fullmatch(r"execute if entity @a\[name=(\S+),advancements=\{(\S+)=true\}\]", text)
            return "Test passed. Count: 1" if match and match.group(1) == self.player and match.group(2) in self.advancements else "Test failed"
        if text == f"data get entity {self.player} Pos":
            x, y, z = self.position
            return f"{self.player} has the following entity data: [{x}d, {y}d, {z}d]"
        if text.startswith(f"data get entity {self.player} Fire"):
            return f"{self.player} has the following entity data: -1s"
        if f"data get entity {self.player} respawn" in text:
            return answer_respawn_query(self.respawn, text)
        if words[0] == "spawnpoint" and words[1] != self.player:
            return "No player was found"
        if text.startswith(f"spawnpoint {self.player}"):
            x, y, z, yaw, pitch = words[2:]
            self.respawn = f'{self.player} has the following entity data: {{dimension: "minecraft:overworld", forced: 1b, pitch: {float(pitch)}f, pos: [I; {x}, {y}, {z}], yaw: {float(yaw)}f}}'
            return f"Set spawn point to {x}, {y}, {z} [{yaw}] in minecraft:overworld for {self.player}"
        if text.startswith("gamerule immediate_respawn "):
            self.immediate_respawn = words[2] == "true"
            return f"Gamerule immediate_respawn is now set to: {words[2]}"
        if text.startswith("scoreboard players get"):
            return f"{self.player} has {len(self.deaths)} [deaths]" if self.deaths else f"Can't get value of deaths for {self.player}; none is set"
        return answer_world_copy(text)


def at(seconds: float, change: Callable[[FakeWorld], None]) -> tuple[float, Callable[[FakeWorld], None]]:
    return T0 + seconds, change


def die(world: FakeWorld) -> None:
    world.deaths.append(world.immediate_respawn)


def give(item: str, count: int = 1):
    return lambda world: world.give(item, count)


def walk_to(x: float, y: float, z: float):
    return lambda world: setattr(world, "position", (float(x), float(y), float(z)))


def grant(advancement: str):
    return lambda world: world.advancements.add(advancement)


def crafting(spent: str, made: str, advancement: str | None = None):
    def craft(world: FakeWorld) -> None:
        world.take(spent)
        world.give(made)
        if advancement:
            world.advancements.add(advancement)

    return craft


TABLE_RUN = [
    at(5, give("minecraft:oak_log", 3)),
    at(12.5, crafting("minecraft:oak_log", "minecraft:oak_planks")),
    at(20, lambda w: (w.take("minecraft:oak_planks"), w.give("minecraft:crafting_table"), w.advancements.add(ROOT_ADVANCEMENT))),
]
PICKAXE_RUN = TABLE_RUN + [
    at(41, give("minecraft:wooden_pickaxe")),
    at(55, lambda w: (w.give("minecraft:cobblestone", 3), w.advancements.add(STONE_AGE))),
    at(70, lambda w: (w.take("minecraft:cobblestone", 3), w.give("minecraft:stone_pickaxe"), w.advancements.add(UPGRADE))),
]


class Sandbox(unittest.TestCase):
    """Runs `run_task` against a FakeWorld with every file the run writes in a temporary directory."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for patch in (
            mock.patch.object(run, "RUNS_DIR", self.root / "runs"),
            mock.patch.object(run, "CHANGES", self.root / "changes.json"),
            mock.patch.object(run, "RESPAWN_RECORD", self.root / "respawn.json"),
            mock.patch.object(run, "ARENA_LOCK", self.root / "arena.lock"),
            mock.patch.object(client_options, "INSTANCES", self.root / "clients"),
            mock.patch.object(early_game.site_env, "server_address", return_value=("mc.example", 25570)),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def play(self, task: str, contestant, events=(), seconds: float | None = None, world: FakeWorld | None = None, real_pause: float = 0.0, connect: Callable[[], object] | None = None, run_id: str | None = None, plan: tuple = ()):
        clock = world.clock if world else FakeClock(real_pause)
        world = world or FakeWorld(clock, list(events), player=contestant.player)
        with mock.patch.object(run, "Rcon", connect or (lambda: world)), mock.patch.object(sys, "stderr", io.StringIO()) as stderr:
            try:
                result = early_game.run_task(SCENE, TASKS[task], contestant, seconds, run_id=run_id, clock=clock.now, sleep=clock.sleep, plan=plan)
            finally:
                self.stderr = stderr.getvalue()
        return result, world


def agent_event(run_id: str, kind: str):
    """A line the agent writes to its events.jsonl at that moment of the run."""

    def write(world: FakeWorld) -> None:
        with (run.RUNS_DIR / run_id / "events.jsonl").open("a") as events:
            events.write(json.dumps({"t": "x", "kind": kind}) + "\n")

    return write


@dataclass
class EndsAt(Human):
    """A contestant that stops on its own once the fake clock reads `at`, as an agent does at its own bound."""

    clock: FakeClock | None = None
    at: float = float("inf")

    def ended(self) -> bool:
        return self.clock.now() >= self.at


class Paused(Sandbox):
    def test_the_game_is_frozen_while_the_agent_waits_out_a_rate_limit_and_neither_the_cap_nor_the_times_count_it(self):
        events = [at(3, agent_event("p", "rate-limit-wait")), at(13, agent_event("p", "rate-limit-resume")), *TABLE_RUN]
        result, world = self.play("table", Human(HUMAN), events, seconds=15, run_id="p")
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertEqual((result["end"], result["done"], result["paused_s"]), ("done", True, 10.0))
        self.assertEqual(result["milestones"], {"log": 4.0, "planks": 4.0, "crafting_table": 10.0}, "the evaluator sees each line at the poll after it")

    def test_a_run_that_ends_frozen_is_unfrozen_before_the_world_is_put_back_and_the_frozen_time_is_not_played(self):
        clock = FakeClock()
        world = FakeWorld(clock, [at(3, agent_event("q", "rate-limit-wait"))])
        result, _ = self.play("table", EndsAt(HUMAN, clock=clock, at=T0 + 8), seconds=5, world=world, run_id="q")
        ticks = [i for i, c in enumerate(world.sent) if c.startswith("tick ")]
        self.assertEqual([world.sent[i] for i in ticks], ["tick freeze", "tick unfreeze"])
        self.assertLess(ticks[1], next(i for i, c in enumerate(world.sent) if c.startswith("clone") and i > ticks[0]))
        self.assertEqual((result["end"], result["run_s"], result["paused_s"]), ("contestant-ended", 4.0, 4.0))


class TelemetryWorld(FakeWorld):
    """A FakeWorld whose server has the lamo-telemetry plugin, its clock 2 s ahead of this machine's."""

    def command(self, text: str) -> str:
        words = text.split()
        if words[:2] != ["lamo", "run"]:
            return super().command(text)
        self.sent.append(text)
        return json.dumps({"ok": True, "active": False, "plugin_version": "0.1.0", "plugin_sha256": "ab12", "server_version": "1.21.11-132-c5eb079 (MC: 1.21.11)", "server_ms": round((time.time() + 2.0) * 1000)})


class ServerRecording(Sandbox):
    def test_the_server_records_the_run_from_before_the_contestant_starts_until_before_the_player_is_sent_back(self):
        clock = FakeClock()
        world = TelemetryWorld(clock, TABLE_RUN)
        samples = '{"type": "tick", "player": "human_a", "x": 900.5, "y": 77.0, "z": 101.5}\n'
        with mock.patch.object(early_game.server_telemetry, "fetch_events", return_value=samples) as fetch:
            result, _ = self.play("table", Human(HUMAN), world=world)
        sent = world.sent
        self.assertLess(sent.index(f"lamo run start {result['run_id']}"), sent.index("lamo run stop"))
        self.assertLess(sent.index("lamo run stop"), sent.index(f"tp {HUMAN} {run.SPAWN_POSE}"))
        fetch.assert_called_once_with(result["run_id"])
        self.assertEqual((Path(result["run_dir"]) / "server.jsonl").read_text(), samples)
        self.assertEqual(result["server"]["status"], "ok")
        self.assertAlmostEqual(result["server"]["clock_offset_s"], 2.0, places=1)

    def test_without_the_plugin_the_run_is_scored_and_says_it_was_not_recorded(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        self.assertEqual((result["done"], result["server"]["status"][:11]), (True, "unavailable"))
        self.assertFalse((Path(result["run_dir"]) / "server.jsonl").exists())


class ClientOptions(Sandbox):
    def write_options(self, **settings: str) -> Path:
        path = client_options.options_path(run.SET.name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("version:4671\nmaxFps:30\nfov:0.5\nrenderDistance:6\nguiScale:0\nkey_key.use:key.mouse.right\n" + "".join(f"{name}:{value}\n" for name, value in settings.items()))
        return path

    def play_changing(self, path: Path, text: str):
        def start(*_):
            path.write_text(text)

        with mock.patch.object(Human, "start", side_effect=start):
            return self.play("table", Human(HUMAN), TABLE_RUN)[0]

    def test_a_run_that_changes_a_guarded_setting_is_not_comparable_and_names_it(self):
        path = self.write_options()
        result = self.play_changing(path, path.read_text().replace("renderDistance:6", "renderDistance:32").replace("key.mouse.right", "key.keyboard.f"))
        self.assertEqual((result["status"], result["client_options_changed"]), ("options-changed", ["key_key.use", "renderDistance"]))
        record = json.loads((Path(result["run_dir"]) / "run.json").read_text())
        self.assertEqual((record["validity"]["status"], record["validity"]["client_options_changed"]), ("options-changed", ["key_key.use", "renderDistance"]))

    def test_the_next_run_on_a_client_a_run_changed_is_not_comparable_either_and_the_result_says_how_to_restore_it(self):
        path = self.write_options()
        first = self.play_changing(path, path.read_text().replace("guiScale:0", "guiScale:4"))
        self.assertEqual(first["client_options_restore"], client_options.RESTORE)
        second, _ = self.play("table", Human(HUMAN), TABLE_RUN, run_id="second")
        self.assertEqual((second["status"], second["client_options_changed"], second["client_options_restore"]), ("options-changed", ["guiScale"], client_options.RESTORE))
        path.write_text(path.read_text().replace("guiScale:4", "guiScale:0"))
        third, _ = self.play("table", Human(HUMAN), TABLE_RUN, run_id="third")
        self.assertEqual((third["status"], third["client_options_changed"], "client_options_restore" in third), ("ok", [], False))

    def test_a_setting_the_run_does_not_guard_may_change(self):
        path = self.write_options()
        result = self.play_changing(path, path.read_text().replace("maxFps:30", "maxFps:60"))
        self.assertEqual((result["status"], result["client_options_changed"]), ("ok", []))

    def test_a_client_that_differs_from_the_template_is_not_comparable_though_the_run_changed_nothing(self):
        self.write_options(fov="0.0")
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        self.assertEqual((result["status"], result["client_options_changed"]), ("options-changed", ["fov"]))

    def test_a_client_whose_options_are_not_on_this_host_is_not_checked(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        self.assertEqual((result["status"], result["client_options_changed"]), ("ok", []))


class HumanFlow(Sandbox):
    def test_a_human_who_makes_the_table_is_done_when_it_shows_up_in_their_inventory(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        self.assertEqual((result["done"], result["end"], result["time_to_done_s"], result["mode"], result["player"]), (True, "done", 20.0, "human", HUMAN))
        self.assertEqual(result["milestones"], {"log": 5.0, "planks": 13.0, "crafting_table": 20.0})
        self.assertEqual(json.loads((Path(result["run_dir"]) / "result.json").read_text()), result)
        self.assertRegex(result["run_id"], r"-early_game-1-table-human$")

    def test_a_step_is_seen_at_the_first_poll_after_it_happens(self):
        result, _ = self.play("table", Human(HUMAN), [at(2.2, give("minecraft:oak_log", 3)), *TABLE_RUN[1:]])
        self.assertEqual(result["milestones"]["log"], 3.0)

    def test_the_pickaxe_is_not_done_at_the_table_and_the_whole_chain_is_timed(self):
        result, _ = self.play("pickaxe", Human(HUMAN), PICKAXE_RUN)
        self.assertEqual((result["done"], result["time_to_done_s"]), (True, 70.0))
        self.assertEqual(list(result["milestones"]), ["log", "planks", "crafting_table", "wooden_pickaxe", "cobblestone", "stone_pickaxe"])
        self.assertEqual(result["milestones"]["cobblestone"], 55.0)

    def test_the_time_cap_ends_a_run_that_is_not_done_and_keeps_the_steps_it_saw(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN[:1], seconds=30)
        self.assertEqual((result["done"], result["time_to_done_s"], result["end"], result["seconds"]), (False, None, "time", 30))
        self.assertEqual(result["milestones"], {"log": 5.0})
        self.assertGreaterEqual(result["run_s"], 30)

    def test_each_task_has_its_own_default_cap(self):
        self.assertEqual((TASKS["table"].seconds, TASKS["pickaxe"].seconds), (600, 1800))
        result, _ = self.play("table", Human(HUMAN))
        self.assertEqual((result["seconds"], result["end"]), (600, "time"))

    def test_a_player_who_had_the_table_and_its_advancement_before_starts_from_nothing(self):
        result, _ = self.play("table", Human(HUMAN), [at(3, give("minecraft:oak_log"))], seconds=10)
        self.assertFalse(result["done"])
        self.assertEqual(result["milestones"], {"log": 3.0})

    def test_a_clear_that_did_not_take_stops_the_run_before_anyone_plays_and_the_arena_is_still_restored(self):
        clock = FakeClock()
        world = FakeWorld(clock, revoke_works=False)
        with self.assertRaises(early_game.StartNotClean):
            self.play("table", Human(HUMAN), world=world)
        self.assertNotIn(f"{HUMAN}: Make a crafting table.", self.stderr)
        self.assertTrue(any(c.startswith("clone") for c in world.sent))
        self.assertFalse((self.root / "changes.json").exists())

    def test_the_player_is_prepared_then_put_on_the_start_and_the_arena_and_spawnpoint_come_back(self):
        _, world = self.play("table", Human(HUMAN), TABLE_RUN)
        sent, start = world.sent, SCENE.start
        index = {c: i for i, c in reversed(list(enumerate(sent)))}
        self.assertLess(index[f"clear {HUMAN}"], index[f"tp {HUMAN} {start.x:g} {start.y} {start.z:g} {start.yaw} {start.pitch}"])
        for setting in ("gamemode survival human_a", "advancement revoke human_a everything", "time set noon", "weather clear", "difficulty peaceful"):
            self.assertIn(setting, sent)
        self.assertLess(index[f"tp {HUMAN} {run.SPAWN_POSE}"], max(i for i, c in enumerate(sent) if c.startswith("clone")))
        self.assertEqual(world.respawn, ORIGINAL_SPAWN)
        self.assertEqual(sent[-2:], ["scoreboard objectives remove deaths", f"whitelist remove {HUMAN}"])
        self.assertEqual([c for c in sent if c.startswith("tp lamo")], [f"tp lamo {run.PARK_POSE}", f"tp lamo {run.SPAWN_POSE}"])

    def test_the_agents_player_waits_in_the_box_corner_while_a_human_plays_and_is_sent_back_after(self):
        _, world = self.play("table", Human(HUMAN), TABLE_RUN)
        sent = world.sent
        self.assertLess(sent.index(f"tp lamo {run.PARK_POSE}"), sent.index(f"clear {HUMAN}"))
        self.assertGreater(sent.index(f"tp lamo {run.SPAWN_POSE}"), sent.index(f"tp {HUMAN} {run.SPAWN_POSE}"))

    def test_the_spawnpoint_is_the_scenes_start_while_the_human_plays(self):
        _, world = self.play("table", Human(HUMAN), TABLE_RUN)
        start = SCENE.start
        spawn = [c for c in world.sent if c.startswith("spawnpoint")]
        self.assertEqual(spawn[0], f"spawnpoint {HUMAN} {int(start.x)} {start.y} {int(start.z)} {start.yaw} {start.pitch}")
        self.assertEqual(spawn[-1], f"spawnpoint {HUMAN} 12 70 -5 90 0")

    def test_the_human_sees_the_objective_in_plain_words_and_nothing_else_about_the_scene(self):
        self.play("table", Human(HUMAN), TABLE_RUN[:1], seconds=5)
        self.assertIn(f"{HUMAN}: Make a crafting table.", self.stderr)
        self.assertNotRegex(self.stderr.lower(), r"tree|stone|grass|outcrop|wood|log")

    def test_the_human_is_told_the_address_the_username_and_the_objective_before_the_run_starts(self):
        self.play("table", Human(HUMAN), TABLE_RUN[:1], seconds=5)
        instructions, started, _ = self.stderr.partition(f"{HUMAN}: Make a crafting table.")
        self.assertIn("mc.example:25570", instructions)
        self.assertIn(f"username {HUMAN}", instructions)
        self.assertIn("The objective: Make a crafting table.", instructions)
        self.assertTrue(started)

    def test_the_human_is_told_the_objective_in_game_chat_once_on_the_server(self):
        clock = FakeClock()
        world = FakeWorld(clock, whitelisted=("lamo",))
        self.play("table", Human(HUMAN), world=world, seconds=5)
        told = [c for c in world.sent if c.startswith(f"tellraw {HUMAN} ")]
        self.assertEqual(len(told), 1)
        self.assertIn("Make a crafting table.", json.loads(told[0].split(" ", 2)[2])["text"])
        self.assertLess(world.sent.index(told[0]), world.sent.index(f"clear {HUMAN}"))

    def test_the_name_is_whitelisted_for_the_run_and_removed_afterwards_when_the_run_added_it(self):
        clock = FakeClock()
        world = FakeWorld(clock, whitelisted=("lamo",))
        self.play("table", Human(HUMAN), world=world, seconds=5)
        self.assertEqual(world.sent[:2], ["whitelist list", f"whitelist add {HUMAN}"])
        self.assertEqual(world.whitelist, ["lamo"])

    def test_a_name_that_was_already_whitelisted_stays(self):
        clock = FakeClock()
        world = FakeWorld(clock, whitelisted=("lamo", HUMAN))
        self.play("table", Human(HUMAN), world=world, seconds=5)
        self.assertFalse(any(c.startswith("whitelist add") or c.startswith("whitelist remove") for c in world.sent))
        self.assertEqual(world.whitelist, ["lamo", HUMAN])

    def test_the_run_waits_for_the_human_to_join_before_touching_the_player(self):
        clock = FakeClock()
        world = FakeWorld(clock, [(40.0 + time, change) for time, change in TABLE_RUN], joins_at=40.0)
        result, _ = self.play("table", Human(HUMAN), world=world)
        self.assertTrue(result["done"])
        poll = f"execute if entity @a[name={HUMAN}]"
        polls = [c for c in world.sent[2:world.sent.index(f"clear {HUMAN}")] if c == poll]
        self.assertGreater(len(polls), 1)

    def test_a_human_who_never_joins_ends_the_run_with_the_name_off_the_whitelist(self):
        clock = FakeClock()
        world = FakeWorld(clock, joins_at=float("inf"))
        with self.assertRaisesRegex(run.PlayerOffline, "did not join"):
            self.play("table", Human(HUMAN), world=world)
        self.assertEqual(world.whitelist, [])
        self.assertFalse(any(c.startswith(("clear", "clone")) for c in world.sent))

    def test_the_name_comes_off_the_whitelist_when_the_start_is_not_clean_too(self):
        clock = FakeClock()
        world = FakeWorld(clock, revoke_works=False)
        with self.assertRaises(early_game.StartNotClean):
            self.play("table", Human(HUMAN), world=world)
        self.assertEqual(world.whitelist, [])

    def test_a_whitelist_remove_that_fails_is_reported_and_does_not_lose_the_score(self):
        clock = FakeClock()
        world = FakeWorld(clock, TABLE_RUN)
        command = world.command

        def failing(text):
            if text.startswith("whitelist remove"):
                raise OSError("connection reset")
            return command(text)

        world.command = failing
        result, _ = self.play("table", Human(HUMAN), world=world)
        self.assertTrue(result["done"])
        self.assertIn(f"whitelist remove failed, {HUMAN} is still whitelisted", self.stderr)

    def test_a_spawnpoint_record_left_for_another_player_does_not_stop_this_players_own_being_saved_and_put_back(self):
        left_for_lamo = run.Respawn(1, 2, 3, 0.0, 0.0, player=run.PLAYER)
        run.RESPAWN_RECORD.write_text(json.dumps(run.asdict(left_for_lamo)))
        clock = FakeClock()
        world = FakeWorld(clock)
        self.play("table", Human(HUMAN), world=world, seconds=5)
        self.assertEqual(world.respawn, ORIGINAL_SPAWN)
        self.assertEqual(run.Respawn(**json.loads(run.RESPAWN_RECORD.read_text())), left_for_lamo)

    def test_ctrl_c_ends_the_run_with_the_score_so_far(self):
        clock = FakeClock()
        world = FakeWorld(clock, TABLE_RUN[:1])
        original, pending = world.command, [True]

        def interrupted(text):
            if clock.at > T0 + 8 and pending:
                pending.clear()
                raise KeyboardInterrupt
            return original(text)

        world.command = interrupted
        result, _ = self.play("table", Human(HUMAN), world=world)
        self.assertEqual((result["end"], result["done"], result["milestones"]), ("stopped", False, {"log": 5.0}))

    def test_after_ctrl_c_the_score_and_the_cleanup_use_a_new_connection_because_the_one_that_was_interrupted_is_not_trusted(self):
        clock = FakeClock()
        world = FakeWorld(clock, TABLE_RUN[:1])
        connections: list["Connection"] = []

        class Connection:
            """The first connection is cut by Ctrl-C and fails from then on, as a socket left half way through a reply does."""

            broken = False

            def __init__(self):
                self.first = not connections
                connections.append(self)

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def command(self, text):
                if self.broken:
                    raise ConnectionError("RCON closed")
                if self.first and clock.at > T0 + 8:
                    self.broken = True
                    raise KeyboardInterrupt
                return world.command(text)

        result, _ = self.play("table", Human(HUMAN), world=world, connect=Connection)
        self.assertEqual((result["end"], result["milestones"]), ("stopped", {"log": 5.0}))
        self.assertGreater(len(connections), 1)
        self.assertEqual(world.respawn, ORIGINAL_SPAWN)
        self.assertEqual(world.whitelist, [])
        self.assertTrue(any(c.startswith("clone") for c in world.sent))
        self.assertFalse((self.root / "changes.json").exists())


class RestoredRegion(Sandbox):
    def clones(self, world: FakeWorld) -> tuple[list[run.Box], list[run.Box]]:
        """The boxes cloned from the world into the backup, and those cloned back (as the boxes they come to)."""
        numbers = [list(map(int, c.split()[1:])) for c in world.sent if c.startswith("clone")]
        saved = [tuple(n[:6]) for n in numbers if n[0] < run.BACKUP_DX]
        back = [(n[6], n[7], n[8], n[6] + n[3] - n[0], n[7] + n[4] - n[1], n[8] + n[5] - n[2]) for n in numbers if n[0] >= run.BACKUP_DX]
        return saved, back

    def test_a_run_saves_and_restores_the_box_with_24_blocks_below_the_floor_and_8_above_and_around_it(self):
        _, world = self.play("table", Human(HUMAN), TABLE_RUN)
        x0, y0, z0, x1, y1, z1 = ARENA_BOX
        whole = (x0 - 8, y0 - 24, z0 - 8, x1 + 8, y1 + 8, z1 + 8)
        saved, back = self.clones(world)
        self.assertEqual(sorted(back), sorted(saved), "each part comes back to where it was taken")
        volumes = [(b[3] - b[0] + 1) * (b[4] - b[1] + 1) * (b[5] - b[2] + 1) for b in saved]
        self.assertEqual(sum(volumes), (whole[3] - whole[0] + 1) * (whole[4] - whole[1] + 1) * (whole[5] - whole[2] + 1), "every block of the region once")
        self.assertEqual((min(b[0] for b in saved), min(b[1] for b in saved), min(b[2] for b in saved), max(b[3] for b in saved), max(b[4] for b in saved), max(b[5] for b in saved)), whole)
        self.assertTrue(all(volume <= 32768 for volume in volumes))

    def test_the_backup_is_walled_in_before_the_first_clone_and_the_walls_come_down_after_the_last_clone_back(self):
        _, world = self.play("table", Human(HUMAN), TABLE_RUN)
        walls = [i for i, c in enumerate(world.sent) if c.startswith("fill") and c.endswith(run.SHELL_BLOCK)]
        clones = [i for i, c in enumerate(world.sent) if c.startswith("clone")]
        self.assertEqual(len(walls), 6)
        self.assertLess(max(walls), min(clones))
        for face in run.shell_faces(run.backup_corner(early_game.REGION)):
            self.assertGreater(world.sent.index(f"fill {' '.join(map(str, face))} air"), max(clones))

class LeavingTheRegion(Sandbox):
    X0, Y0, Z0, X1, Y1, Z1 = early_game.REGION

    def test_a_player_who_stays_inside_is_recorded_as_having_stayed(self):
        result, _ = self.play("table", Human(HUMAN), TABLE_RUN)
        self.assertEqual((result["left_region"], result["left_region_s"], result["region"]), (False, None, list(early_game.REGION)))

    def test_walking_out_below_above_or_to_the_side_is_seen_at_the_first_poll_outside(self):
        for name, outside in (
            ("down a shaft", (900.5, self.Y0 - 0.5, 101.5)),
            ("up a tower", (900.5, self.Y1 + 1.2, 101.5)),
            ("east", (self.X1 + 1.5, 77.0, 101.5)),
            ("north", (900.5, 77.0, self.Z0 - 0.3)),
        ):
            with self.subTest(name):
                result, _ = self.play("table", Human(HUMAN), [*TABLE_RUN, at(9.5, walk_to(*outside))], run_id=name)
                self.assertEqual((result["left_region"], result["left_region_s"]), (True, 10.0))

    def test_coming_back_does_not_clear_it_and_the_first_time_out_is_kept(self):
        events = [*TABLE_RUN, at(7, walk_to(self.X1 + 5, 77, 101.5)), at(11, walk_to(900.5, 77, 101.5)), at(14, walk_to(self.X0 - 5, 77, 101.5))]
        result, _ = self.play("table", Human(HUMAN), events)
        self.assertEqual((result["left_region"], result["left_region_s"]), (True, 7.0))

    def test_the_edge_blocks_of_the_region_are_inside(self):
        result, _ = self.play("table", Human(HUMAN), [*TABLE_RUN, at(3, walk_to(self.X1 + 0.99, self.Y0 + 0.0, self.Z0 + 0.0))])
        self.assertFalse(result["left_region"])


class Scoring(unittest.TestCase):
    def test_clear_with_a_count_of_zero_reports_how_many_the_player_carries(self):
        class Rcon:
            sent: list[str] = []

            def __init__(self, reply):
                self.reply = reply

            def command(self, text):
                Rcon.sent.append(text)
                return self.reply

        self.assertEqual(early_game.count_item(Rcon("Found 3 matching item(s) on player lamo"), "lamo", "minecraft:oak_log"), 3)
        self.assertEqual(early_game.count_item(Rcon("Found 1 matching item(s) on player lamo"), "lamo", "minecraft:oak_log"), 1)
        self.assertEqual(early_game.count_item(Rcon("No items were found on player lamo"), "lamo", "minecraft:oak_log"), 0)
        self.assertEqual(Rcon.sent[0], "clear lamo minecraft:oak_log 0")
        with self.assertRaises(run.PlayerOffline):
            early_game.count_item(Rcon("No player was found"), "lamo", "x")
        with self.assertRaises(run.UnexpectedReply):
            early_game.count_item(Rcon("Unknown or incomplete command"), "lamo", "x")

    def test_an_advancement_test_reads_passed_with_or_without_a_count_and_failed(self):
        class Rcon:
            def __init__(self, reply):
                self.reply = reply

            def command(self, text):
                self.text = text
                return self.reply

        for reply, expected in (("Test passed", True), ("Test passed. Count: 1", True), ("Test failed", False)):
            self.assertEqual(early_game.has_advancement(Rcon(reply), "lamo", UPGRADE), expected, reply)
        rcon = Rcon("Test failed")
        early_game.has_advancement(rcon, "lamo", UPGRADE)
        self.assertEqual(rcon.text, "execute if entity @a[name=lamo,advancements={minecraft:story/upgrade_tools=true}]")
        with self.assertRaises(run.UnexpectedReply):
            early_game.has_advancement(Rcon("Unknown or incomplete command"), "lamo", UPGRADE)

    def test_an_item_made_and_used_up_between_polls_is_still_seen_through_its_advancement(self):
        class Rcon:
            def command(self, text):
                return "No items were found on player lamo" if text.startswith("clear") else "Test passed"

        progress = early_game.Progress({})
        progress.poll(Rcon(), "lamo", 3.04)
        self.assertEqual(set(progress.seen), {"crafting_table", "cobblestone", "stone_pickaxe"})
        self.assertEqual(progress.seen["cobblestone"], 3.0)

    def test_a_task_is_done_by_its_item_alone_or_by_its_advancement_alone(self):
        class Rcon:
            def __init__(self, item: bool, advancement: bool):
                self.item, self.advancement = item, advancement

            def command(self, text):
                if text.startswith("clear"):
                    return "Found 1 matching item(s) on player lamo" if self.item and "stone_pickaxe" in text else "No items were found on player lamo"
                return "Test passed" if self.advancement and "upgrade_tools" in text else "Test failed"

        for item, advancement in ((True, False), (False, True), (True, True)):
            progress = early_game.Progress({})
            progress.poll(Rcon(item, advancement), "lamo", 9)
            self.assertTrue(progress.done(TASKS["pickaxe"]), (item, advancement))
        progress = early_game.Progress({})
        progress.poll(Rcon(False, False), "lamo", 9)
        self.assertFalse(progress.done(TASKS["pickaxe"]))

    def test_the_two_tasks_are_worded_plainly_and_end_at_the_item_and_advancement_the_user_named(self):
        self.assertEqual({name: task.objective for name, task in TASKS.items()}, {"table": "Make a crafting table.", "pickaxe": "Make a stone pickaxe."})
        self.assertEqual((TASKS["table"].goal.item, TASKS["table"].goal.advancement), ("minecraft:crafting_table", "minecraft:story/root"))
        self.assertEqual((TASKS["pickaxe"].goal.item, TASKS["pickaxe"].goal.advancement), ("minecraft:stone_pickaxe", "minecraft:story/upgrade_tools"))


PROGRAMMING_AGENT = textwrap.dedent(
    """
    import json, os, signal, sys, time
    flags = dict(zip(sys.argv[1:-1:2], sys.argv[2::2]))
    run = os.path.join(flags["--runs-root"], flags["--run-id"])
    for part in ("records/bash", "control"):
        os.makedirs(os.path.join(run, part), exist_ok=True)
    json.dump({"argv": sys.argv[1:], "env": sorted(os.environ), "ai": json.load(open(flags["--ai-config"]))}, open(os.path.join(run, "argv.json"), "w"))
    def line(kind, name, status="ok", **attrs):
        return {"run": flags["--run-id"], "execution": None, "span": "s", "parent": None, "kind": kind, "name": name, "start": "2026-10-26T05:00:00.000Z", "end": "2026-10-26T05:00:00.000Z", "status": status, "attrs": attrs}
    trace = [
        line("turn", "main", cost=0, error=None, tokens={"input": 2, "output": 140, "cacheRead": 2134, "cacheWrite": 0}),
        line("turn", "main", "error", cost=0, error='429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}' if "--refused" in sys.argv else "aborted"),
        line("tool-call", "bash"), line("tool-call", "bash", "error"), line("tool-call", "bash", "refused", error="ToolDisabled"),
        line("execution", "execution"), line("execution", "execution"), line("event", "hello"),
        line("game-action", "move", command="c1"), line("game-action", "look", command="c2"), line("game-action", "gui.click", "error", error="StaleScreen"),
        line("game-action", "move", "unknown", error="ApplicationUnknown"), line("event", "move", "refused", code="no-control"),
        line("model-call", "decision.query", cost=0.002, httpStatuses=[200], tokens={"input": 900, "output": 3, "cacheRead": 0, "cacheWrite": 0}), line("model-call", "llm.generate", cost=0, httpStatuses=[529, 529] if "--gave-up-call" in sys.argv else [529, 200]),
        line("model-call", "llm.generate", "refused", code="busy"),
        line("observation", "observe"),
    ]
    open(os.path.join(run, "control", "trace.jsonl"), "w").write("".join(json.dumps(l) + "\\n" for l in trace))
    for command in ("1", "2", "3"):
        open(os.path.join(run, "records", "bash", command + ".json"), "w").write("{}")
    open(os.path.join(run, "records", "papercut.jsonl"), "w").write('{"summary": "a"}\\n{"summary": "b"}\\n')
    manifest = os.path.join(run, "records", "manifest.json")
    started = {"code": {"commit": "0445f10dbf580def86dd3a8311d551b6ca370688", "dirty": True, "diffSha256": "9f2c41aa" + "0" * 56, "untrackedSha256": None}, "models": {"main": {"route": "claude", "model": "claude-opus-5-5"}}, "switches": {"heightGrid": False, "crosshair": True, "entities": False, "pngLevel": None}, "knowledge": {"seedSha256": None}, "versions": {"image": "localhost/lamo-sandbox:latest", "imageId": "5a1db0c4"}, "mainModel": "main", "tools": {"available": ["bash", "say"], "disabled": ["say"]}, "limits": {"spendUsd": 5, "timeCapS": 600}, "pause": {"firstWaitMs": 2000, "maxWaitMs": 60000, "maxPauseMs": 900000}}
    write_manifest = lambda value: (open(manifest + ".tmp", "w").write(json.dumps(value)), os.replace(manifest + ".tmp", manifest))
    end = lambda outcome: (write_manifest({**started, "mainModel": "changed-after-the-start", "status": "finished", "outcome": outcome}), sys.exit(0))
    if "--killed" in sys.argv:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGUSR1, signal.SIG_IGN)
    else:
        signal.signal(signal.SIGTERM, lambda *_: end({"ended": "stopped"}))
        signal.signal(signal.SIGUSR1, lambda *_: end({"ended": "finished"}))
    if "--post-run-429" in sys.argv:
        def post_run_refused(*_):
            refused = [line("phase", "post-run"), line("turn", "main", "error", error="429 rate_limit_error"), line("model-call", "llm.generate", httpStatuses=[429])]
            open(os.path.join(run, "control", "trace.jsonl"), "a").write("".join(json.dumps({**l, "start": "2026-10-26T05:01:00.000Z", "end": "2026-10-26T05:01:00.000Z"}) + "\\n" for l in refused))
            pause("rate-limit-wait")
            end({"ended": "finished"})
        signal.signal(signal.SIGUSR1, post_run_refused)
    if "--slow-post-run" in sys.argv:
        signal.signal(signal.SIGUSR1, lambda *_: open(os.path.join(run, "finishing"), "w").close())
    write_manifest({**started, "status": "running", "outcome": None})
    pauses = os.path.join(run, "records", "rate-limits.jsonl")
    pause = lambda kind: open(pauses, "a").write(json.dumps({"t": "x", "kind": kind, "service": "main-loop", "status": 429}) + "\\n")
    if "--paused" in sys.argv:
        pause("rate-limit-wait"), time.sleep(0.5), pause("rate-limit-resume")
    if "--gave-up" in sys.argv:
        pause("rate-limit-wait"), time.sleep(0.3), pause("rate-limit-give-up"), end({"ended": "rate-limited"})
    if "--stopped-waiting" in sys.argv:
        pause("rate-limit-wait"), time.sleep(0.3), end({"ended": "stopped"})
    if "--fails" in sys.argv:
        end({"failed": "the bridge did not answer"})
    if "--quits" in sys.argv:
        end({"ended": "time"})
    if "--idles" in sys.argv:
        end({"ended": "idle", "idleS": 600.2, "lastTurnS": 40.5})
    import subprocess
    open(os.path.join(run, "child.pid"), "w").write(str(subprocess.Popen(["sleep", "60"]).pid))
    for message in sys.stdin:
        open(os.path.join(run, "received.txt"), "a").write(message)
    time.sleep(60)
    """
)
RECONCILE = textwrap.dedent(
    """
    import json, os, sys
    manifest = os.path.join(sys.argv[1], "records", "manifest.json")
    before = json.load(open(manifest))
    open(manifest + ".tmp", "w").write(json.dumps({**before, "status": "interrupted", "outcome": {"interrupted": {"reconciledAt": "t"}}}))
    os.replace(manifest + ".tmp", manifest)
    print(json.dumps({"fence": "released", "containers": [], "bash": [], "executions": [], "manifest": before["status"]}))
    """
)


class ProgrammingAgentFlow(Sandbox):
    def setUp(self):
        super().setUp()
        self.token = self.root / "bridge-token"
        self.token.write_text("test-token")
        self.bridge = FakeBridge([(200, 1), (200, 2)])
        self.addCleanup(self.bridge.close)
        setting = mock.patch.object(run, "SET", replace(run.SET, bridge_url=self.bridge.url, bridge_token_file=self.token))
        setting.start()
        self.addCleanup(setting.stop)
        self.frame = mock.patch.object(programming_agent.urllib.request, "urlopen")
        self.urlopen = self.frame.start()
        self.addCleanup(self.frame.stop)
        self.urlopen.side_effect = client_answers()

    def test_the_result_records_the_mods_source_frame_dimensions(self):
        result, _ = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        self.assertEqual(result["source_frame_size"], {"width": 1280, "height": 720})
        request = self.urlopen.call_args_list[-1].args[0]
        self.assertEqual(request.full_url, f"{run.SET.bridge_url}/frame?format=png&size=source")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-token")

    def test_the_clients_screen_is_recorded_in_the_evaluators_run_dir_and_nothing_of_it_in_the_agents(self):
        result, _ = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        index = Path(result["run_dir"]) / "client-frames" / "index.jsonl"
        kept = [json.loads(line)["file"] for line in index.read_text().splitlines()]
        self.assertTrue(kept)
        self.assertEqual(result["client_frames"]["frames"], len(kept))
        self.assertFalse(any(path.name in kept or path.name == "client-frames" for path in self.records(result).rglob("*")))

    def test_each_death_shows_the_death_screen_for_the_agents_runtime_to_respawn_from_and_the_deaths_are_counted(self):
        world = FakeWorld(FakeClock(0.05), [*TABLE_RUN, at(3, die), at(8, die)], player=run.PLAYER)
        world.immediate_respawn = True
        result, _ = self.play("table", self.agent(), world=world)
        self.assertEqual(world.deaths, [False, False])
        self.assertEqual(result["deaths"], 2)

    def test_missing_source_frame_headers_fail_before_the_agent_starts(self):
        self.urlopen.side_effect = client_answers(headers={})
        with self.assertRaisesRegex(run.RunFailed, "source frame size"):
            self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)

    def agent(self, *flags: str) -> programming_agent.ProgrammingAgent:
        script, reconcile = self.root / "programming_agent.py", self.root / "reconcile.py"
        script.write_text(PROGRAMMING_AGENT)
        reconcile.write_text(RECONCILE)
        return programming_agent.ProgrammingAgent("programming", tuple(flags), (sys.executable, str(script)), self.root / "agent-runs", reconcile_command=(sys.executable, str(reconcile)))

    def test_planned_messages_reach_the_agents_stdin_one_line_each_and_are_recorded_with_when_they_went(self):
        plan = interventions.plan([interventions.Message(4, "Continue."), interventions.Message(2, "Stop the running work now.")], None)
        result, _ = self.play("table", self.agent(), [at(9, give("minecraft:crafting_table"))], real_pause=0.1, plan=plan)
        self.assertEqual((self.records(result) / "received.txt").read_text(), "Stop the running work now.\nContinue.\n")
        self.assertEqual(result["interventions"], [{"kind": "message", "at_s": 2, "text": "Stop the running work now.", "sent_s": 2.0, "delivered": True}, {"kind": "message", "at_s": 4, "text": "Continue.", "sent_s": 4.0, "delivered": True}])
        self.assertEqual((result["end"], result["status"]), ("done", "ok"))
        description = json.loads((Path(result["run_dir"]) / "run.json").read_text())["description"]
        self.assertEqual(description["interventions"], [step.planned() for step in plan])

    def test_a_planned_kill_ends_the_run_as_killed_with_its_process_group_dead_and_the_run_reconciled_and_still_valid(self):
        plan = interventions.plan([interventions.Message(1, "Hello.")], interventions.Kill(3))
        agent = self.agent("--killed")
        result, world = self.play("table", agent, TABLE_RUN, real_pause=0.1, plan=plan)
        self.assertEqual((result["end"], result["done"], result["agent_outcome"], result["status"]), ("killed", False, "interrupted", "ok"))
        self.assertEqual(agent.process.returncode, -signal.SIGKILL)
        kill = result["interventions"][-1]
        self.assertEqual((kill["kind"], kill["sent_s"], kill["signal"], kill["reconcile"]["exit_code"], kill["reconcile"]["settled"]["manifest"]), ("kill", 3.0, "SIGKILL", 0, "running"))
        child = int((self.records(result) / "child.pid").read_text())
        self.assertFalse(Path(f"/proc/{child}").exists() and Path(f"/proc/{child}/stat").read_text().split()[2] != "Z", "the agent's child died with it")
        self.assertTrue(any(c.startswith("clone") for c in world.sent), "the arena is put back")

    def records(self, result) -> Path:
        return self.root / "agent-runs" / result["run_id"]

    def test_the_agent_gets_the_objective_the_set_and_its_model_and_nothing_of_the_evaluator(self):
        evaluators = {"LAMO_RUN_DIR": "/evaluator/run", "LAMO_RUN_CONTEXT": "{}", "ANTHROPIC_API_KEY": "host-key"}
        with mock.patch.dict(os.environ, evaluators):
            result, _ = self.play("pickaxe", self.agent("--disable-tool", "edit"), PICKAXE_RUN, real_pause=0.05)
        given = json.loads((self.records(result) / "argv.json").read_text())
        flags = dict(zip(given["argv"][:-1:2], given["argv"][1::2]))
        self.assertEqual(given["argv"][-1], "Make a stone pickaxe.")
        self.assertEqual((flags["--run-id"], flags["--player"], flags["--server"], flags["--seconds"], flags["--disable-tool"]), (result["run_id"], run.PLAYER, "mc.example:25570", "1800", "edit"))
        self.assertEqual((flags["--bridge"], flags["--token-file"], flags["--liveeval-set"]), (run.SET.bridge_url, str(run.SET.bridge_token_file), run.SET.name))
        image = json.loads((run.ROOT / "sandbox" / "image.json").read_text())
        self.assertEqual(flags["--image"], f"{image['name']}:{image['tag']}")
        self.assertEqual(given["ai"]["aliases"]["main"], {"route": "anthropic", "model": "claude-opus-5-5"})
        self.assertIn("PATH", given["env"])
        self.assertFalse(set(evaluators) & set(given["env"]))
        self.assertNotIn(str(self.root / "agent-runs"), result["run_dir"])
        self.assertEqual((result["done"], result["agent_outcome"], result["agent_run_dir"]), (True, "finished", str(self.records(result))))

    def test_the_result_counts_turns_calls_inputs_executions_and_cost_from_the_trace_and_bash_commands_and_papercuts_from_the_records(self):
        result, _ = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        counted = {key: result[key] for key in ("mind_turns", "model_calls", "inputs_applied", "inputs_refused", "rate_limited_calls", "status", "bash_commands", "executions", "papercuts")}
        self.assertEqual(counted, {"mind_turns": 2, "model_calls": {"mind": 2, "decision.query": 1, "llm.generate": 1}, "inputs_applied": 2, "inputs_refused": 2, "rate_limited_calls": 0, "status": "ok", "bash_commands": 3, "executions": 2, "papercuts": 2})
        self.assertAlmostEqual(result["cost_usd"], 0.002)

    def test_the_result_has_the_code_metrics_of_the_trace(self):
        result, _ = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        code = result["code"]
        self.assertEqual((code["executions"], code["game_requests"], code["plumbing_errors"]), (2, 4, {"ApplicationUnknown": 1, "NoControl": 1, "StaleScreen": 1}))
        self.assertEqual(code["ai_calls"], {})

    def test_a_refused_main_loop_turn_or_a_429_or_529_as_a_calls_last_answer_makes_the_run_rate_limited(self):
        for flag in ("--refused", "--gave-up-call"):
            with self.subTest(flag=flag):
                result, _ = self.play("table", self.agent(flag), TABLE_RUN, real_pause=0.05, run_id=flag)
                self.assertEqual((result["rate_limited_calls"], result["status"]), (1, "rate-limited"))

    def test_the_game_is_frozen_while_the_agent_waits_out_a_rate_limit_and_the_run_stays_valid(self):
        result, world = self.play("table", self.agent("--paused"), [at(30, give("minecraft:crafting_table"))], real_pause=0.05)
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertGreater(result["paused_s"], 0)
        self.assertEqual((result["done"], result["rate_limited_calls"], result["status"]), (True, 0, "ok"))

    def test_an_agent_that_gave_up_waiting_is_rate_limited_and_the_game_is_unfrozen(self):
        result, world = self.play("table", self.agent("--gave-up"), TABLE_RUN, real_pause=0.05)
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertEqual((result["end"], result["agent_outcome"], result["status"]), ("contestant-ended", "rate-limited", "rate-limited"))

    def test_an_agent_stopped_during_a_wait_that_never_resumed_is_rate_limited_and_the_game_is_unfrozen(self):
        result, world = self.play("table", self.agent("--stopped-waiting"), TABLE_RUN, real_pause=0.05)
        self.assertEqual([c for c in world.sent if c.startswith("tick ")], ["tick freeze", "tick unfreeze"])
        self.assertEqual((result["agent_outcome"], result["status"]), ("stopped", "rate-limited"))
        self.assertTrue(result["unresumed_wait"])

    def test_a_run_its_score_ended_tells_the_agent_the_run_is_over_and_the_agent_exits_by_itself(self):
        agent = self.agent()
        result, _ = self.play("table", agent, TABLE_RUN, real_pause=0.05)
        self.assertEqual((result["end"], result["agent_outcome"], agent.terminated), ("done", "finished", False))

    def test_a_rate_limit_in_the_post_run_turn_leaves_the_scored_run_valid(self):
        result, _ = self.play("table", self.agent("--post-run-429"), TABLE_RUN, real_pause=0.05)
        self.assertEqual((result["agent_outcome"], result["rate_limited_calls"], result["unresumed_wait"], result["status"]), ("finished", 0, False, "ok"))

    def test_ctrl_c_skips_the_post_run_turn(self):
        clock = FakeClock(0.05)
        agent = self.agent()
        world = FakeWorld(clock, TABLE_RUN[:1], player=agent.player)
        original, pending = world.command, [True]

        def interrupted(text):
            if clock.at > T0 + 8 and pending:
                pending.clear()
                raise KeyboardInterrupt
            return original(text)

        world.command = interrupted
        result, _ = self.play("table", agent, world=world)
        self.assertEqual((result["end"], result["agent_outcome"]), ("stopped", "stopped"))

    def test_ctrl_c_during_the_post_run_turn_ends_it_and_keeps_the_score(self):
        agent = self.agent("--slow-post-run")

        def ctrl_c_once_finishing():
            while not any(self.root.glob("agent-runs/*/finishing")):
                real_sleep(0.02)
            signal.raise_signal(signal.SIGINT)

        finishing = threading.Thread(target=ctrl_c_once_finishing, daemon=True)
        finishing.start()
        result, _ = self.play("table", agent, TABLE_RUN, real_pause=0.05)
        finishing.join()
        self.assertEqual((result["done"], result["agent_outcome"], result["status"]), (True, "stopped", "ok"))
        self.assertTrue((Path(result["run_dir"]) / run_record.RESULT).exists())

    def test_an_agent_that_ends_at_its_own_time_cap_ends_the_run_with_one_last_poll(self):
        result, _ = self.play("table", self.agent("--quits"), [at(0, give("minecraft:oak_log"))], real_pause=0.3)
        self.assertEqual((result["end"], result["agent_outcome"], result["milestones"]), ("contestant-ended", "time", {"log": 0.0}))

    def test_an_agent_that_ends_idle_ends_the_run_and_its_record_has_its_idle_time_and_last_turn(self):
        result, _ = self.play("table", self.agent("--idles"), [at(0, give("minecraft:oak_log"))], real_pause=0.3)
        usage = json.loads((Path(result["run_dir"]) / "run.json").read_text())["usage"]
        self.assertEqual((result["end"], result["agent_outcome"], usage["idle_s"], usage["last_turn_s"]), ("contestant-ended", "idle", 600.2, 40.5))

    def test_an_agent_killed_after_the_grace_keeps_the_score_with_no_outcome(self):
        agent = self.agent("--killed")
        with mock.patch.object(run, "STOP_GRACE_S", 0.3), mock.patch.object(programming_agent, "POST_RUN_WAIT_S", 0.3):
            result, world = self.play("table", agent, TABLE_RUN, real_pause=0.05)
        self.assertEqual((result["done"], agent.process.returncode, result["agent_outcome"]), (True, -signal.SIGKILL, None))
        self.assertTrue(any(c.startswith("clone") for c in world.sent))

    def test_an_agent_that_failed_or_left_no_records_is_a_failed_run_and_the_arena_is_restored(self):
        silent = programming_agent.ProgrammingAgent(command=(sys.executable, "-c", "print('no bridge')"), runs_root=self.root / "agent-runs")
        for run_id, agent, message in (("failed", self.agent("--fails"), "bridge did not answer"), ("silent", silent, "no run records: no bridge")):
            with self.subTest(message=message):
                world = FakeWorld(FakeClock(0.05), TABLE_RUN, player=run.PLAYER)
                with self.assertRaisesRegex(run.RunFailed, message):
                    self.play("table", agent, world=world, run_id=run_id)
                self.assertTrue(any(c.startswith("clone") for c in world.sent))

    def test_the_agent_plays_as_the_agents_player_and_is_cleared_and_sent_back_like_a_human(self):
        result, world = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        self.assertEqual(result["player"], run.PLAYER)
        self.assertIn(f"clear {run.PLAYER}", world.sent)
        self.assertIn(f"tp {run.PLAYER} {run.SPAWN_POSE}", world.sent)
        self.assertTrue(any(c.startswith("clone") for c in world.sent))

    def test_a_spawnpoint_record_left_for_a_human_does_not_stop_the_agents_player_getting_its_spawnpoint_back(self):
        run.respawn_record(HUMAN).write_text(json.dumps(run.asdict(run.Respawn(1, 2, 3, 0.0, 0.0, player=HUMAN))))
        _, world = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        self.assertEqual(world.respawn, ORIGINAL_SPAWN.replace(HUMAN, run.PLAYER))

    def test_a_human_who_leaves_mid_run_leaves_no_spawnpoint_record_and_a_later_agent_run_gets_its_own_back(self):
        world = FakeWorld(FakeClock(), TABLE_RUN[:1], leaves_at=T0 + 8)
        with self.assertRaises(run.PlayerOffline):
            self.play("table", Human(HUMAN), world=world)
        self.assertFalse(run.respawn_record(HUMAN).exists())
        self.assertIn(f"{HUMAN} is offline; it keeps the scene's spawnpoint", self.stderr)
        self.assertEqual(world.whitelist, [])

        lamo = FakeWorld(FakeClock(0.05), TABLE_RUN, player=run.PLAYER)
        self.play("table", self.agent(), world=lamo)
        self.assertEqual(lamo.respawn, ORIGINAL_SPAWN.replace(HUMAN, run.PLAYER))

    def test_the_agents_player_carries_nothing_of_the_run_afterwards(self):
        result, world = self.play("table", self.agent(), TABLE_RUN, real_pause=0.05)
        self.assertTrue(result["done"])
        self.assertEqual(world.inventory, {})

    def test_a_contestant_that_fails_to_stop_still_has_the_arena_and_player_put_back(self):
        class Unstoppable(Human):
            def stop(self):
                raise OSError("stop failed")

        clock = FakeClock()
        world = FakeWorld(clock)
        with self.assertRaisesRegex(OSError, "stop failed"):
            self.play("table", Unstoppable(HUMAN), world=world, seconds=5)
        self.assertEqual(world.respawn, ORIGINAL_SPAWN)
        self.assertTrue(any(c.startswith("clone") for c in world.sent))
        self.assertEqual(world.sent[-2:], ["scoreboard objectives remove deaths", f"whitelist remove {HUMAN}"])

    def test_an_agent_that_does_not_start_is_a_failed_run_and_the_arena_is_restored(self):
        clock = FakeClock()
        world = FakeWorld(clock, player=run.PLAYER)
        with self.assertRaisesRegex(run.RunFailed, "did not start"):
            self.play("table", programming_agent.ProgrammingAgent(command=("/no/such/agent",), runs_root=self.root / "agent-runs"), world=world)
        self.assertTrue(any(c.startswith("clone") for c in world.sent))


class CommandLine(unittest.TestCase):
    def args(self, **given) -> argparse.Namespace:
        defaults = {"task": "table", "seconds": None, "human": None, "label": None, "agent_args": "", "stall_seconds": None, "message_at": [], "kill_at": None}
        return argparse.Namespace(**{**defaults, **given})

    def run_cli(self, **given):
        with mock.patch.object(early_game, "run_task", return_value={}) as run_task:
            early_game.run_cli(SCENE, self.args(**given))
        return run_task.call_args

    def test_a_human_run_uses_the_named_player_and_the_tasks_own_cap_unless_told_otherwise(self):
        call = self.run_cli(human=HUMAN)
        self.assertEqual((call.args[1], call.args[2], call.args[3]), (TASKS["table"], Human(HUMAN), None))
        self.assertEqual(self.run_cli(human=HUMAN, seconds=90.0, task="pickaxe").args[1:], (TASKS["pickaxe"], Human(HUMAN), 90.0))

    def test_only_test_names_may_play_and_the_error_says_why(self):
        for name in ("owner_player", "lamo", "human_", "Human_a", "human_A", "human_abcdefghijk", "human_a-b", "xhuman_a", "human_a\n"):
            with self.assertRaisesRegex(SystemExit, "test name.*clears the player's inventory", msg=name):
                self.run_cli(human=name)

    def test_test_names_are_accepted(self):
        for name in ("human_a", "human_0", "human_abcdefghij", "human_a1b2c3"):
            self.assertEqual(self.run_cli(human=name).args[2], Human(name))

    def test_an_agent_run_runs_the_programming_agent_with_its_flags(self):
        contestant = self.run_cli(agent_args="--disable-tool edit").args[2]
        self.assertEqual((type(contestant), contestant.label, contestant.args), (programming_agent.ProgrammingAgent, "programming", ("--disable-tool", "edit")))
        self.assertEqual(self.run_cli(label="opus").args[2].label, "opus")

    def test_the_command_line_plans_messages_in_time_order_and_the_kill_last(self):
        call = self.run_cli(message_at=["20:Continue.", "5:Stop: now."], kill_at=30.0)
        self.assertEqual(call.kwargs["plan"], (interventions.Message(5, "Stop: now."), interventions.Message(20, "Continue."), interventions.Kill(30)))

    def test_the_command_line_refuses_what_makes_no_sense(self):
        nonsense = ({"message_at": ["5"]}, {"message_at": ["x:hello"]}, {"message_at": ["5: "]}, {"message_at": ["40:late"], "kill_at": 30.0}, {"kill_at": -1.0}, {"human": HUMAN, "kill_at": 5.0}, {"human": HUMAN, "message_at": ["5:hi"]})
        for given in ({"task": None}, {"task": "axe"}, {"human": HUMAN, "label": "x"}, {"human": HUMAN, "agent_args": "--disable-tool edit"}, *nonsense):
            with self.assertRaises(SystemExit, msg=str(given)):
                self.run_cli(**given)

if __name__ == "__main__":
    unittest.main()
