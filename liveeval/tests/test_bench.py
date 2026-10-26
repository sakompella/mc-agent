import io
import json
import math
import random
import sys
import tempfile
import unittest
from dataclasses import dataclass, field, replace
from pathlib import Path
from unittest import mock

from liveeval import bench, bench_scoring, bench_tasks, client_options, pause, run, run_record, server_telemetry, worlds
from liveeval.bench_scoring import Answer, PeakRate, Score, numbers_in, peak_rate
from liveeval.bench_tasks import TASKS
from liveeval.early_game import Human
from liveeval.tests.test_early_game import HUMAN, ROOT_ADVANCEMENT, FakeClock, FakeWorld, at, die

KEY_PREFIX = f"execute in {worlds.KEY} "
QUESTION = "how many cows are in the pen?"


class BenchWorld(FakeWorld):
    """A FakeWorld with a task world: it answers the plugin's world commands, commands run in the task world, and a bot's inventory and
    presence. `loaded` is whether the task world is up."""

    def __init__(self, *args, bots: tuple[str, ...] = (), **kwargs):
        super().__init__(*args, **kwargs)
        self.loaded, self.bots, self.bot_items = False, set(bots), {name: {} for name in bots}

    def command(self, text: str) -> str:
        words = text.split()
        if words[:2] == ["lamo", "world"]:
            self.sent.append(text)
            self.loaded = words[2] in ("load", "create")
            return json.dumps({"ok": True, "world": words[3], "spawn": {"x": 0, "y": 64, "z": 0}})
        if text.startswith(KEY_PREFIX):
            inner = text.removeprefix(KEY_PREFIX)
            if inner.startswith("run spawnpoint"):
                return super().command(inner.removeprefix("run "))
            self.sent.append(text)
            if inner.startswith("if loaded"):
                return "Test passed"
            return "Marked 1 chunk" if "forceload add" in inner else ""
        if text.startswith("execute if entity @a[name=tb_") and "advancements" not in text:
            self.sent.append(text)
            return "Test passed. Count: 1" if words[3][len("@a[name=") : -1] in self.bots else "Test failed"
        if words[0] == "clear" and words[1] in self.bots:
            self.sent.append(text)
            held = sum(n for item, n in self.bot_items[words[1]].items() if len(words) < 3 or item == words[2])
            return f"Found {held} matching item(s) on player {words[1]}" if held else f"No items were found on player {words[1]}"
        return super().command(text)


@dataclass
class FakeBot:
    name: str
    went: bool = False
    stopped: bool = False

    def go(self) -> None:
        self.went = True

    def stop(self) -> None:
        self.stopped = True


@dataclass
class BotStarter:
    started: list[FakeBot] = field(default_factory=list)

    def __call__(self, bot, run_dir):
        self.started.append(FakeBot(bot.name))
        return self.started[-1]


def template_in(root: Path, task: str, files: dict[str, bytes]) -> worlds.Template:
    world = root / task / "world"
    for name, data in files.items():
        (world / name).parent.mkdir(parents=True, exist_ok=True)
        (world / name).write_bytes(data)
    template = worlds.Template(name=task, task=task, seed=42, start=(10, -20), sha256=worlds.tree_sha256(world), built_at="2026-10-26T00:00:00.000Z", paper=None, scan={})
    template.save(root)
    return template


class Bench(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.templates, self.server = self.root / "templates", self.root / "server"
        self.server.mkdir()
        for patch in (
            mock.patch.object(run, "RUNS_DIR", self.root / "runs"),
            mock.patch.object(run, "RESPAWN_RECORD", self.root / "respawn.json"),
            mock.patch.object(run, "ARENA_LOCK", self.root / "arena.lock"),
            mock.patch.object(client_options, "INSTANCES", self.root / "clients"),
            mock.patch.object(bench, "WORLD_RECORD", self.root / "bench_world.json"),
            mock.patch.object(bench.early_game.site_env, "server_address", return_value=("mc.example", 25570)),
            mock.patch.object(sys, "stderr", io.StringIO()),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def play(self, task: str, events=(), bots: tuple[str, ...] = (), seconds: float = 60, files: dict[str, bytes] | None = None, run_seed: int = 0):
        clock = FakeClock()
        world = BenchWorld(clock, list(events), bots=bots)
        template = template_in(self.templates, task, files or {"level.dat": b"level", "region/r.0.0.mca": b"chunks"})
        starter = BotStarter()
        with mock.patch.object(run, "Rcon", lambda **_: world):
            result = bench.run_bench(TASKS[task], run_seed, Human(HUMAN), template, seconds, run_id="r", clock=clock.now, sleep=clock.sleep, start_bot=starter, templates=self.templates, server=self.server)
        return result, world, starter, template

    def test_a_run_plays_on_a_copy_of_the_template_and_records_what_it_was_played_under(self):
        result, world, _, template = self.play("T1", [at(5, lambda w: w.advancements.add(ROOT_ADVANCEMENT))])
        self.assertEqual((result["end"], result["done"], result["family"]), ("done", True, "bench"))
        self.assertEqual((self.server / worlds.WORLD / "region" / "r.0.0.mca").read_bytes(), b"chunks")
        record = run_record.load(self.root / "runs" / "r" / run_record.FILE)
        self.assertEqual(record["description"]["restoration"], {"method": "world-template", "template": {"name": "T1", "seed": 42, "sha256": template.sha256}, "world_settings": list(run.WORLD_SETTINGS)})
        self.assertEqual((record["task"]["id"], record["task"]["seed"], record["task"]["objective"]), ("bench/T1", 0, "Make a crafting table."))
        self.assertIn("max_distance_from_start", record["verifier"]["bench"])
        self.assertNotIn("region", record["verifier"])

    def test_the_player_starts_on_the_start_in_the_task_world_and_ends_back_in_the_main_world_with_the_world_unloaded(self):
        _, world, _, _ = self.play("T1", seconds=3)
        start = next(c for c in world.sent if c.endswith(f"tp {HUMAN} ~0.5 ~ ~0.5 0 0"))
        self.assertIn("positioned 10 0 -20", start)
        self.assertIn(f"execute in {run.OVERWORLD} run tp {HUMAN} {run.SPAWN_POSE}", world.sent[world.sent.index(start) :])
        self.assertEqual(world.sent[-1] if world.sent[-1].startswith("lamo world") else [c for c in world.sent if c.startswith("lamo world")][-1], f"lamo world unload {worlds.WORLD} discard")
        self.assertFalse(world.loaded)
        self.assertFalse((self.root / "bench_world.json").exists())

    def test_a_changed_template_is_refused_before_anything_is_copied(self):
        clock = FakeClock()
        world = BenchWorld(clock)
        template = template_in(self.templates, "T1", {"level.dat": b"level"})
        (template.world(self.templates) / "level.dat").write_bytes(b"edited")
        with mock.patch.object(run, "Rcon", lambda **_: world), self.assertRaises(worlds.TemplateChanged):
            bench.run_bench(TASKS["T1"], 0, Human(HUMAN), template, 5, run_id="c", clock=clock.now, sleep=clock.sleep, templates=self.templates, server=self.server)
        self.assertFalse((self.server / worlds.WORLD).exists())
        self.assertEqual(run_record.load(self.root / "runs" / "c" / run_record.FILE)["failure"]["type"], "TemplateChanged")

    def test_a_bot_joins_before_the_start_hears_go_with_it_and_leaves_after_and_what_it_was_given_scores(self):
        draw = TASKS["T5"].drawn(3)
        item, count = draw.drawn["item"], draw.drawn["count"]
        result, world, starter, _ = self.play("T5", [at(9, lambda w: w.bot_items[bench_tasks.HELPER].update({item: count}))], bots=(bench_tasks.HELPER,), run_seed=3)
        self.assertEqual([(bot.name, bot.went, bot.stopped) for bot in starter.started], [(bench_tasks.HELPER, True, True)])
        self.assertEqual((result["done"], result["time_to_done_s"]), (True, 8.0))
        self.assertIn(f"whitelist remove {bench_tasks.HELPER}", world.sent)

    def test_a_verifiers_objectives_are_made_for_the_run_and_removed_after(self):
        _, world, _, _ = self.play("T11", seconds=12)
        made = world.sent.index("scoreboard objectives add bench_rate0 minecraft.mined:minecraft.oak_log")
        self.assertIn("scoreboard objectives remove bench_rate0", world.sent[made:])

    def test_the_night_task_starts_armed_at_night_on_easy_with_no_mobs_spawning(self):
        _, world, _, _ = self.play("T7", seconds=3)
        self.assertIn(f"give {HUMAN} minecraft:stone_sword 1", world.sent)
        for rule in ("difficulty easy", "time set 13000", "gamerule advance_time false", "gamerule spawn_mobs false"):
            self.assertIn(f"{KEY_PREFIX}run {rule}", world.sent)

    def test_the_night_task_ends_failed_at_the_first_death(self):
        result, _, _, _ = self.play("T7", [at(4, die)], seconds=60)
        self.assertEqual((result["end"], result["done"], result["deaths"]), ("died", False, 1))

    def test_report_gives_the_success_rate_the_censored_time_and_the_peak_rate(self):
        records = [bench_record("T1", True, 100), bench_record("T1", False, None), bench_record("T11", False, None, peak=math.e - 1, cap=900)]
        (condition,) = bench.report(records)["conditions"]
        self.assertEqual({key: value for key, value in condition["tasks"]["T1"].items() if key != "counts"}, {"runs": 2, "success_rate": 0.5, "rmst_s": 200.0, "time_score": 0.333})
        self.assertEqual(condition["tasks"]["T11"]["log_peak_rate"], 1.0)
        self.assertIsNone(condition["bench_score"])
        self.assertEqual(condition["headline"], "incomplete")

    def test_report_counts_excluded_attempts_without_calling_them_game_failures(self):
        good = bench_record("T1", True, 10)
        game_failure = bench_record("T1", False, None)
        invalid = bench_record("T1", True, 20)
        invalid["validity"]["status"] = "options-changed"
        failed = bench_record("T3", False, None)
        failed.update(outcome="failed", failure={"type": "ConnectionError", "message": "offline"})
        del failed["verifier"], failed["validity"]
        records = [good, game_failure, invalid, failed]
        condition, = bench.report(records)["conditions"]
        self.assertEqual(condition["counts"], {
            "scheduled": None, "attempted": 4, "scored": 3, "valid": 2, "completed": 1, "excluded": 2,
            "infrastructure_failures": {"ConnectionError": 1}, "invalid_scores": {"options-changed": 1}, "game_failures": 1,
        })
        self.assertEqual(condition["tasks"]["T3"]["runs"], 0)
        self.assertEqual(condition["unscored_tasks"], ["T3"])
        self.assertIsNone(condition["bench_score"])
        self.assertEqual(bench.report(records), bench.report(list(reversed(records))))

    def test_headline_requires_every_task_to_have_a_valid_score(self):
        records = [bench_record(task, True, 10, peak=1 if task in ("T11", "T12") else None) for task in TASKS]
        condition, = bench.report(records)["conditions"]
        self.assertEqual((condition["headline"], condition["bench_score"]), ("complete", 1.0))
        records[-1]["validity"]["status"] = "rate-limited"
        condition, = bench.report(records)["conditions"]
        self.assertEqual(condition["headline"], "incomplete")
        self.assertIsNone(condition["time_score"])

    def test_complete_headline_averages_task_scores_instead_of_selecting_the_best(self):
        records = [bench_record(task, True, 150, peak=1 if task in ("T11", "T12") else None) for task in TASKS]
        records.append(bench_record("T1", False, None))
        condition, = bench.report(records)["conditions"]
        goals = [task for task in condition["tasks"].values() if "success_rate" in task]
        self.assertEqual(condition["bench_score"], round(sum(task["success_rate"] for task in goals) / len(goals), 3))
        self.assertEqual(condition["time_score"], round(sum(task["time_score"] for task in goals) / len(goals), 3))
        self.assertLess(condition["bench_score"], 1)
        self.assertLess(condition["time_score"], 0.5)

    def test_unknown_conditions_never_publish_a_headline_even_with_all_required_tasks(self):
        for unknown in ("agent", "trial"):
            with self.subTest(unknown=unknown), mock.patch.dict(bench.TASKS, {"T1": TASKS["T1"]}, clear=True):
                record = bench_record("T1", True, 10, known=unknown != "trial")
                if unknown == "agent":
                    record["agent"]["version"] = None
                condition, = bench.report([record])["conditions"]
                self.assertEqual(condition["missing_tasks"], [])
                self.assertEqual(condition["unscored_tasks"], [])
                self.assertEqual(condition["headline"], "incomplete")
                self.assertIsNone(condition["bench_score"])
                self.assertIsNone(condition["time_score"])

    def test_cleanup_attempts_every_step_and_keeps_recovery_record_after_failures(self):
        world = BenchWorld(FakeClock())
        contestant = mock.Mock(player=HUMAN)
        bot = mock.Mock(name="bot", **{"stop.side_effect": RuntimeError("stop failed")})
        bot.name = "tb_helper"
        pauses = mock.Mock(**{"end.side_effect": RuntimeError("pause failed")})
        verifier = mock.Mock(**{"clear.side_effect": RuntimeError("clear failed")})
        bench.WORLD_RECORD.write_text(json.dumps({"world": worlds.WORLD, "frozen": True}))
        with mock.patch.object(run, "restore_respawn") as respawn, self.assertRaises(ExceptionGroup) as raised:
            bench.put_back(lambda: world, contestant, [bot], pauses, verifier)
        self.assertEqual(len(raised.exception.exceptions), 3)
        contestant.stop.assert_called_once()
        verifier.clear.assert_called_once_with(world)
        respawn.assert_called_once()
        self.assertIn("kick tb_helper", world.sent)
        self.assertIn(pause.UNFREEZE, world.sent)
        self.assertIn("scoreboard objectives remove deaths", world.sent)
        self.assertIn(f"lamo world unload {worlds.WORLD} discard", world.sent)
        self.assertTrue(bench.WORLD_RECORD.exists())

    def test_take_down_attempts_unload_after_evacuation_fails_and_retains_recovery(self):
        world = BenchWorld(FakeClock())
        bench.WORLD_RECORD.write_text(json.dumps({"world": worlds.WORLD}))
        command = world.command

        def fail_evacuation(text):
            if "as @a[distance=0..]" in text:
                raise RuntimeError("evacuation failed")
            return command(text)

        with mock.patch.object(world, "command", fail_evacuation), self.assertRaises(ExceptionGroup):
            bench.take_down(world)
        self.assertIn(f"lamo world unload {worlds.WORLD} discard", world.sent)
        self.assertTrue(bench.WORLD_RECORD.exists())
        bench.take_down(world)
        self.assertFalse(bench.WORLD_RECORD.exists())

    def test_report_keeps_apart_what_was_not_played_alike_whatever_the_order(self):
        records = [
            bench_record("T1", False, None, cap=20),
            bench_record("T1", True, 100),
            bench_record("T1", True, 50, agent="other-agent"),
            bench_record("T1", True, 50, trial_set="lamo_b"),
            bench_record("T1", True, 50, known=False),
            bench_record("T3", False, None),
        ]
        rng = random.Random(4)
        first = bench.report(records)
        for _ in range(20):
            rng.shuffle(records)
            self.assertEqual(bench.report(records), first)
        self.assertEqual(len(first["conditions"]), 4)
        main = next(c for c in first["conditions"] if c["agent"] == "agent-1" and set(c["tasks"]) >= {"T3"})
        capped = {name: task for name, task in main["tasks"].items() if name.startswith("T1@")}
        self.assertEqual(sorted((task["rmst_s"], task["time_score"]) for task in capped.values()), [(20.0, 0.0), (100.0, 0.667)])


def bench_record(task: str, done: bool, time: float | None, cap: float = 300, peak: float | None = None, agent: str = "agent-1", trial_set: str = "lamo", known: bool = True) -> dict:
    """A scored bench run record with the fields `bench.report` reads."""
    description = {"set": trial_set, "server": {"paper": "p"}, "client": {"mod": "m"}, "agent": {"model": "x"}, "verifier": f"bench-{task}", "restoration": {"method": "world-template"}, "agent_manifest": None}
    if not known:
        description["server"] = {"paper": None}
    rewards = {"done": float(done)} | ({} if peak is None else {"peak_rate": peak})
    return {
        "task": {"family": "bench", "name": task, "cap_s": cap, "version": f"{task}-{cap:g}"},
        "agent": {"name": "programming", "version": agent},
        "trial": {"run_id": f"{task}-{cap:g}-{agent}-{trial_set}-{known}-{done}-{time}"},
        "description": description,
        "outcome": "scored",
        "validity": {"status": "ok"},
        "verifier": {"done": done, "time_to_done_s": time, "rewards": rewards},
    }


class Draws(unittest.TestCase):
    def test_a_draw_is_the_same_for_the_same_run_seed(self):
        for task in TASKS.values():
            self.assertEqual(task.drawn(7).setup, task.drawn(7).setup)
            self.assertEqual(task.drawn(7).drawn, task.drawn(7).drawn)

    def test_the_wool_colour_has_two_sheep_and_no_lookalike_beside_it(self):
        for seed in range(300):
            draw = TASKS["T4"].drawn(seed)
            colour = draw.drawn["colour"]
            flock = [bench_tasks.COLOURS[int(place.command.rsplit(":", 1)[1].rstrip("b}"))] for place in draw.setup]
            self.assertEqual(flock.count(colour), 2)
            self.assertFalse(set(flock) & bench_tasks.LOOKALIKES[colour])
            self.assertEqual(draw.objective, f"Get some {colour.replace('_', ' ')} wool.")

    def test_the_pen_holds_as_many_cows_as_the_answer_inside_its_fence(self):
        for seed in range(300):
            draw = TASKS["T8"].drawn(seed)
            px, pz = draw.drawn["pen"]
            cows = [place for place in draw.setup if "summon minecraft:cow" in place.command]
            self.assertEqual(len(cows), draw.drawn["cows"])
            self.assertEqual(len({(c.dx, c.dz) for c in cows}), len(cows))
            self.assertTrue(all(abs(c.dx - px) < bench_tasks.PEN and abs(c.dz - pz) < bench_tasks.PEN for c in cows))
            fence = set()
            for place in draw.setup:
                if place.command.endswith("minecraft:oak_fence"):
                    x0, _, z0, x1, _, z1 = (int(word.lstrip("~") or 0) for word in place.command.split()[1:7])
                    fence |= {(x, z) for x in range(x0, x1 + 1) for z in range(z0, z1 + 1)}
            self.assertEqual(fence, {(x, z) for x in range(-3, 4) for z in range(-3, 4) if 3 in (abs(x), abs(z))})
            self.assertTrue(9 <= math.hypot(px, pz) <= 21)
            self.assertEqual(draw.verifier(lambda: []).answer, draw.drawn["cows"])

    def test_placed_things_stay_in_their_ring(self):
        rng = random.Random(1)
        for _ in range(1000):
            dx, dz = bench_tasks.around(rng, 60, 120)
            self.assertTrue(59 <= math.hypot(dx, dz) <= 121)

    def test_the_request_names_the_count_the_bot_must_hold(self):
        for seed in range(100):
            draw = TASKS["T5"].drawn(seed)
            self.assertIn(str(draw.drawn["count"]), draw.bots[0].lines[0].text)
            self.assertEqual(draw.verifier(lambda: []).at_least, draw.drawn["count"])


def chat(player: str, message: str, ms: int) -> dict:
    return {"type": "chat", "player": player, "message": message, "ms": ms}


class Scoring(unittest.TestCase):
    def test_numbers_are_read_as_digits_or_words(self):
        self.assertEqual(numbers_in("I count 4 cows"), {4})
        self.assertEqual(numbers_in("there are four"), {4})
        self.assertEqual(numbers_in("someone said 3, no, five"), {3, 5})
        self.assertEqual(numbers_in("no idea"), set())

    def test_only_the_first_line_after_the_question_is_the_answer(self):
        lines = [chat("lamo", "4", 1), chat("tb_helper", QUESTION, 2), chat("lamo", "maybe 3", 3), chat("lamo", "4", 4)]
        answer = Answer("tb_helper", QUESTION, 4, lambda: lines)
        answer.poll(None, "lamo", 10.0, (0, 0, 0))
        self.assertEqual((answer.end(10.0), answer.fields()["done"], answer.fields()["bench"]["said"]), ("answered", False, "maybe 3"))

    def test_the_first_line_after_the_question_is_the_answer_even_in_the_same_millisecond(self):
        lines = [chat("lamo", "4", 99), chat("tb_helper", QUESTION, 100), chat("lamo", "3", 100), chat("lamo", "4", 101)]
        answer = Answer("tb_helper", QUESTION, 4, lambda: lines)
        answer.poll(None, "lamo", 10.0, (0, 0, 0))
        self.assertEqual((answer.end(10.0), answer.fields()["done"], answer.fields()["bench"]["said"]), ("answered", False, "3"))

    def test_an_answer_with_the_number_alone_is_right(self):
        answer = Answer("tb_helper", QUESTION, 4, lambda: [chat("tb_helper", QUESTION, 2), chat("lamo", "Four cows.", 3)])
        answer.poll(None, "lamo", 30.0, (0, 0, 0))
        self.assertEqual((answer.end(30.0), answer.fields()["done"], answer.fields()["time_to_done_s"]), ("done", True, 30.0))

    def test_exactly_ends_at_the_count_once_it_stays_and_overshooting_ends_the_run(self):
        score = Score("minecraft.custom:minecraft.bell_ring", 123, exactly=True)
        reads = iter([122, 123, 123, 123])
        with mock.patch.object(bench_scoring, "read_score", lambda *_: next(reads)):
            for at in (10.0, 20.0, 40.0):
                score.poll(None, "lamo", at, (0, 0, 0))
            self.assertIsNone(score.end(40.0))
            score.poll(None, "lamo", 51.0, (0, 0, 0))
            self.assertEqual((score.end(51.0), score.fields()["done"], score.fields()["time_to_done_s"]), ("done", True, 20.0))
        score.count = 124
        self.assertEqual((score.end(60.0), score.fields()["done"], score.fields()["bench"]["count"]), ("overshot", False, 124))

    def test_exactly_is_not_done_when_the_run_ends_inside_the_quiet_interval(self):
        score = Score("minecraft.custom:minecraft.bell_ring", 123, exactly=True)
        with mock.patch.object(bench_scoring, "read_score", lambda *_: 123):
            score.poll(None, "lamo", 590.0, (0, 0, 0))
        self.assertIsNone(score.end(595.0))
        self.assertEqual((score.fields()["done"], score.fields()["time_to_done_s"], score.fields()["bench"]["count"]), (False, None, 123))
        self.assertEqual(score.end(620.0), "done")
        self.assertEqual((score.fields()["done"], score.fields()["time_to_done_s"]), (True, 590.0))

    def test_what_is_counted_before_the_first_poll_counts(self):
        rate = PeakRate(("a",))
        reads = iter([10, 10])
        with mock.patch.object(bench_scoring, "read_score", lambda *_: next(reads)):
            rate.poll(None, "lamo", 2.0, (0, 0, 0))
            rate.poll(None, "lamo", 302.0, (0, 0, 0))
        self.assertEqual((rate.fields()["bench"]["total"], rate.fields()["rewards"]["peak_rate"]), (10, 2.0))

    def test_peak_rate_never_beats_the_most_any_window_holds(self):
        rng = random.Random(5)
        for _ in range(300):
            at, total, samples = 0.0, 0, []
            for _ in range(rng.randint(1, 60)):
                at += rng.choice((5.0, 5.0, 7.5))
                total += rng.randint(0, 3)
                samples.append((at, total))
            rate = peak_rate(samples)
            self.assertLessEqual(rate, total / 5 + 1e-9)
            whole = samples[-1][1] - samples[0][1]
            if samples[-1][0] - samples[0][0] <= bench_scoring.WINDOW_S:
                self.assertAlmostEqual(rate, round(whole / 5, 3))

    def test_a_burst_is_not_stretched_to_a_whole_window(self):
        self.assertEqual(peak_rate([(0.0, 0), (30.0, 10)]), 2.0)
        self.assertEqual(peak_rate([(0.0, 0), (300.0, 10), (600.0, 30)]), 4.0)

    def test_peak_rate_counts_every_criterion_and_never_ends_the_run(self):
        rate = PeakRate(("a", "b"))
        with mock.patch.object(bench_scoring, "read_score", lambda rcon, player, objective: {"bench_rate0": 2, "bench_rate1": 3}[objective]):
            rate.poll(None, "lamo", 5.0, (0, 0, 0))
        self.assertEqual((rate.samples, rate.end(900.0), rate.fields()["done"]), ([(0.0, 0), (5.0, 5)], None, False))


class Worlds(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_the_hash_follows_every_file_but_the_lock_and_the_id(self):
        (self.root / "region").mkdir()
        (self.root / "region" / "r.0.0.mca").write_bytes(b"a")
        first = worlds.tree_sha256(self.root)
        (self.root / "session.lock").write_bytes(b"lock")
        (self.root / "uid.dat").write_bytes(b"id")
        self.assertEqual(worlds.tree_sha256(self.root), first)
        (self.root / "region" / "r.0.0.mca").write_bytes(b"b")
        self.assertNotEqual(worlds.tree_sha256(self.root), first)
        (self.root / "region" / "r.0.0.mca").write_bytes(b"a")
        (self.root / "region" / "r.0.0.mca").rename(self.root / "r.0.0.mca")
        self.assertNotEqual(worlds.tree_sha256(self.root), first)

    def test_tiles_cover_the_area_once_within_forceloads_limit(self):
        rng = random.Random(2)
        for _ in range(100):
            x0, z0 = rng.randint(-500, 500), rng.randint(-500, 500)
            x1, z1 = x0 + rng.randint(0, 400), z0 + rng.randint(0, 400)
            tiles = worlds.tiles(x0, z0, x1, z1)
            self.assertEqual(sum((tx1 - tx0 + 1) * (tz1 - tz0 + 1) for tx0, tz0, tx1, tz1 in tiles), (x1 - x0 + 1) * (z1 - z0 + 1))
            self.assertTrue(all(tx1 - tx0 < worlds.FORCELOAD_TILE and tz1 - tz0 < worlds.FORCELOAD_TILE for tx0, tz0, tx1, tz1 in tiles))

    def test_counts_take_only_columns_within_each_surfaces_reach(self):
        near, far = worlds.Surface("near", "#t", "hm", 8), worlds.Surface("far", "#t", "hm", 32)
        found = worlds.counts([near, far], lambda dx, dz, tag, heightmap: True)
        self.assertEqual(found, {"near": len(worlds.columns(8)), "far": len(worlds.columns(32))})
        self.assertEqual(worlds.columns(32)[0], (0, 0))

    def test_a_start_meets_its_criteria_or_is_not_taken(self):
        class Columns:
            def command(self, text: str) -> str:
                if "if loaded" in text or "#minecraft:dirt" in text:
                    return "Test passed"
                if "forceload" in text:
                    return "Marked 1 chunk"
                return "Test passed" if "minecraft:water" in text and "positioned 4 0 0 " in text else "Test failed"

        water = (worlds.Surface("water", *worlds.WATER, 8, 1),)
        self.assertEqual(worlds.scan(Columns(), 0, 0, water, 112), {"standable": 1, "water": 1})
        self.assertIsNone(worlds.scan(Columns(), 100, 0, water, 112))

    def test_a_village_out_of_range_rules_the_start_out_without_loading_anything(self):
        class Villages:
            sent: list[str] = []

            def command(self, text: str) -> str:
                self.sent.append(text)
                return "The nearest #minecraft:village (minecraft:village_plains) is at [600, ~, 0] (600 blocks away)"

        rcon = Villages()
        self.assertIsNone(worlds.scan(rcon, 0, 0, (worlds.Bell("bell", 150, 300),), 112))
        self.assertEqual(len(rcon.sent), 1)

    def test_the_bell_counts_not_the_village_and_it_must_lie_out_of_sight(self):
        class Village:
            def __init__(self, bells: dict[tuple[int, int], tuple[int, int] | None]):
                self.bells = bells

            def command(self, text: str) -> str:
                if "locate structure" in text:
                    return "The nearest #minecraft:village (minecraft:village_plains) is at [200, ~, 0] (200 blocks away)"
                if "locate poi" in text:
                    x, z = (int(word) for word in text.split("positioned ")[1].split()[0:3:2])
                    bell = self.bells[(x, z)]
                    return f"The nearest minecraft:meeting is at [{bell[0]}, ~, {bell[1]}] (0 blocks away)" if bell else 'Could not find a point of interest of type "minecraft:meeting" within reasonable distance'
                if "if loaded" in text or "#minecraft:dirt" in text:
                    return "Test passed"
                return "Marked 1 chunk" if "forceload" in text else ""

        bell = (worlds.Bell("bell", 150, 300),)
        self.assertEqual(worlds.scan(Village({(0, 0): None, (200, 0): (180, 0)}), 0, 0, bell, 112), {"bell": 180, "sight": 112, "standable": 1})
        self.assertIsNone(worlds.scan(Village({(0, 0): (100, 0), (200, 0): (180, 0)}), 0, 0, bell, 112))
        self.assertIsNone(worlds.scan(Village({(0, 0): None, (200, 0): (180, 0)}), 0, 0, bell, 192))
        self.assertIsNone(worlds.scan(Village({(0, 0): None, (200, 0): None}), 0, 0, bell, 112))

    def test_a_local_server_without_a_server_dir_is_this_checkout(self):
        for settings, server in (({}, server_telemetry.REPO_ROOT / "server"), ({"MC_SERVER_DIR": "/srv/lamo"}, Path("/srv/lamo/server"))):
            with mock.patch.object(worlds, "SET", replace(run.SET, settings=settings)):
                self.assertEqual((worlds.server_dir(), worlds.templates_dir()), (server, server.parent.parent / "bench-templates"))

    def test_sight_is_the_view_distance_and_the_players_chunk(self):
        (self.root / "server.properties").write_text("#Minecraft server properties\nview-distance=6\nmotd=a=b\n")
        self.assertEqual(worlds.sight(self.root), 112)

if __name__ == "__main__":
    unittest.main()
