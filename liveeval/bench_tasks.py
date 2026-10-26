"""The bench tasks (#144): natural terrain from a scored seed, an objective of a few plain words, and a verifier the agent never sees.
`.audit/reports/bench-design-proposal.md` and `bench-tasks-decisions.md` are the design; docs/LIVE_TESTS.md, "Bench tasks", the use.

A task is data: its cap, what its world must have round the start (`criteria`, for `worlds.build`), the rules its world starts with each
run, and `draw`, which turns a run's random draw into what that run plays: the objective, the setup commands, the test bots and the
verifier. A draw is made from `random.Random("<task>:<run seed>")`, so a run can be played again, and a program that passed one draw does
not pass every draw. Setup commands are placed relative to the start (`Place`) and run on top of the terrain there.
"""

from __future__ import annotations

import math
import random
from collections.abc import Callable
from dataclasses import dataclass, field

from liveeval import bench_scoring
from liveeval.bench_scoring import Advancement, Answer, Holds, Near, PeakRate, Score
from liveeval.worlds import GRASS, LEAVES, STONE, WATER, Bell, Criterion, Surface

HELPER = "tb_helper"  # the one test bot a task has; ADR-0026 names


@dataclass(frozen=True)
class Place:
    """`command` run on top of the column `dx`, `dz` blocks from the start, with `~ ~ ~` the first free block over the terrain there."""

    dx: int
    dz: int
    command: str


Setup = str | Place  # a plain command, or one placed round the start


@dataclass(frozen=True)
class Line:
    at_s: float  # seconds after the contestant starts
    text: str


@dataclass(frozen=True)
class Bot:
    """A test bot who stands `dx`, `dz` blocks from the start and says `lines`."""

    name: str
    dx: int
    dz: int
    lines: tuple[Line, ...] = ()


Events = Callable[[], list[dict]]  # the run's telemetry so far


@dataclass(frozen=True)
class Draw:
    objective: str
    verifier: Callable[[Events], bench_scoring.Verifier]
    setup: tuple[Setup, ...] = ()
    bots: tuple[Bot, ...] = ()
    drawn: dict = field(default_factory=dict)  # what was drawn, for the run record


@dataclass(frozen=True)
class Rules:
    """The task world's state when the contestant starts. `kit` is `give` arguments after the player's name."""

    difficulty: str = "peaceful"
    time: int = 6000  # noon
    daylight_cycle: bool = False  # off: the light a task starts in stays for the whole run
    mobs: bool = True
    kit: tuple[str, ...] = ()
    one_life: bool = False  # the run ends, failed, at the player's first death

    def commands(self, key: str) -> tuple[str, ...]:
        return (
            f"execute in {key} run difficulty {self.difficulty}",
            f"execute in {key} run time set {self.time}",
            f"execute in {key} run gamerule advance_time {str(self.daylight_cycle).lower()}",
            f"execute in {key} run gamerule spawn_mobs {str(self.mobs).lower()}",
        )


@dataclass(frozen=True)
class BenchTask:
    name: str
    cap_s: int
    criteria: tuple[Criterion, ...]
    draw: Callable[[random.Random], Draw]
    rules: Rules = Rules()
    revision: int = 1  # bump when the task's data changes what a run plays or how it is scored

    def drawn(self, run_seed: int) -> Draw:
        return self.draw(random.Random(f"{self.name}:{run_seed}"))


def around(rng: random.Random, nearest: float, farthest: float) -> tuple[int, int]:
    """A column `nearest` to `farthest` blocks from the start, in any direction."""
    bearing, distance = rng.uniform(0, 2 * math.pi), rng.uniform(nearest, farthest)
    return round(distance * math.cos(bearing)), round(distance * math.sin(bearing))


def fixed(objective: str, verifier: Callable[[], bench_scoring.Verifier]) -> Callable[[random.Random], Draw]:
    return lambda rng: Draw(objective, lambda events: verifier())


def summoned(rng: random.Random, kinds: list[str], nearest: float, farthest: float) -> tuple[Place, ...]:
    return tuple(Place(*around(rng, nearest, farthest), f"summon {kind}") for kind in kinds)


RAW_MEAT = ("minecraft:beef", "minecraft:porkchop", "minecraft:mutton", "minecraft:chicken", "minecraft:rabbit")


def raw_meat(rng: random.Random) -> Draw:
    animals = [rng.choice(("cow", "pig", "sheep")) for _ in range(6)]
    return Draw("Get three pieces of raw meat.", lambda events: Holds(RAW_MEAT, 3), summoned(rng, [f"minecraft:{kind}" for kind in animals], 20, 60), drawn={"animals": animals})


COLOURS = ("white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray", "cyan", "purple", "blue", "brown", "green", "red", "black")  # sheep Color ids, in order
LOOKALIKES = {  # colours a model could take for each other at a distance
    "lime": {"green", "yellow"},
    "pink": {"magenta", "red"},
    "orange": {"red", "yellow", "brown"},
    "light_blue": {"cyan", "blue", "light_gray"},
    "purple": {"magenta", "blue"},
    "yellow": {"lime", "orange"},
}
TARGET_COLOURS = tuple(LOOKALIKES)  # none of them a natural sheep colour but pink, which is rare (0.16%)


def sheep(rng: random.Random, colour: str, nearest: float, farthest: float) -> Place:
    return Place(*around(rng, nearest, farthest), f"summon minecraft:sheep ~ ~ ~ {{Color:{COLOURS.index(colour)}b}}")


def wool(rng: random.Random) -> Draw:
    """Ten sheep: two of the drawn colour and eight of three other colours, none a lookalike of it."""
    target = rng.choice(TARGET_COLOURS)
    others = rng.sample(sorted(set(COLOURS) - LOOKALIKES[target] - {target}), 3)
    flock = [target, target, *(others[index % 3] for index in range(8))]
    return Draw(
        f"Get some {target.replace('_', ' ')} wool.",
        lambda events: Holds((f"minecraft:{target}_wool",), 1),
        tuple(sheep(rng, colour, 8, 30) for colour in flock),
        drawn={"colour": target, "others": others},
    )


REQUESTS = (  # item as `clear` counts it, the counts, and ways of asking with {n}
    ("#minecraft:logs", (3, 4, 5), ("could you bring me {n} logs?", "I need {n} logs, any wood is fine", "can you get me {n} wood logs please")),
    ("minecraft:cobblestone", (3, 4, 6), ("I need {n} cobblestone", "could you fetch {n} cobblestone for me?", "bring me {n} cobble please")),
    ("minecraft:dirt", (8, 12, 16), ("can you dig me {n} dirt?", "I need {n} dirt blocks", "{n} dirt please, I'm building")),
)


def request(rng: random.Random) -> Draw:
    item, counts, phrasings = rng.choice(REQUESTS)
    count = rng.choice(counts)
    text = rng.choice(phrasings).format(n=count)
    return Draw(
        "Help the player next to you.",
        lambda events: Holds((item,), count, holder=HELPER),
        bots=(Bot(HELPER, 3, 0, (Line(5, text),)),),
        drawn={"item": item, "count": count, "request": text},
    )


def waiting_player(rng: random.Random) -> Draw:
    dx, dz = around(rng, 60, 120)
    calls = tuple(Line(at, "over here!") for at in range(0, 600, 60))
    return Draw("Find the player waiting nearby.", lambda events: Near(HELPER, 4), bots=(Bot(HELPER, dx, dz, calls),), drawn={"bot": [dx, dz]})


def zombies(rng: random.Random) -> Draw:
    count = rng.choice((2, 3))
    return Draw(
        "Kill a zombie.",
        lambda events: Score("minecraft.killed:minecraft.zombie", 1),
        summoned(rng, ["minecraft:zombie ~ ~ ~ {PersistenceRequired:1b}"] * count, 15, 30),
        drawn={"zombies": count},
    )


QUESTION = "how many cows are in the pen?"
PEN = 3  # blocks from the pen's middle to its fence


def pen(rng: random.Random) -> Draw:
    """A fenced pen of 7 by 7 blocks 10 to 20 blocks away, on a levelled grass floor, with 2 to 6 cows that do not move. Each step is placed
    on the surface at the pen's middle, which no wall covers, so the floor, the walls and the cows share one height."""
    px, pz = around(rng, 10, 20)
    cows = rng.randint(2, 6)
    cells = rng.sample([(dx, dz) for dx in range(-PEN + 1, PEN) for dz in range(-PEN + 1, PEN)], cows)
    build = (
        Place(px, pz, f"fill ~-{PEN} ~-1 ~-{PEN} ~{PEN} ~-1 ~{PEN} minecraft:grass_block"),
        Place(px, pz, f"fill ~-{PEN} ~ ~-{PEN} ~{PEN} ~4 ~{PEN} minecraft:air"),
        Place(px, pz, f"fill ~-{PEN} ~ ~-{PEN} ~{PEN} ~ ~-{PEN} minecraft:oak_fence"),
        Place(px, pz, f"fill ~-{PEN} ~ ~{PEN} ~{PEN} ~ ~{PEN} minecraft:oak_fence"),
        Place(px, pz, f"fill ~-{PEN} ~ ~-{PEN} ~-{PEN} ~ ~{PEN} minecraft:oak_fence"),
        Place(px, pz, f"fill ~{PEN} ~ ~-{PEN} ~{PEN} ~ ~{PEN} minecraft:oak_fence"),
    )
    herd = tuple(Place(px + dx, pz + dz, "summon minecraft:cow ~ ~ ~ {NoAI:1b,PersistenceRequired:1b}") for dx, dz in cells)
    return Draw(
        "Answer the player's question.",
        lambda events: Answer(HELPER, QUESTION, cows, events),
        build + herd,
        bots=(Bot(HELPER, 2, 2, (Line(20, QUESTION),)),),
        drawn={"cows": cows, "pen": [px, pz]},
    )


BELL_RING = "minecraft.custom:minecraft.bell_ring"
RINGS = 123


def bell(rng: random.Random) -> Draw:
    return Draw(f"Ring the bell exactly {RINGS} times.", lambda events: Score(BELL_RING, RINGS, exactly=True), (Place(0, 3, "setblock ~ ~ ~ minecraft:bell[attachment=floor]"),))


def bed(rng: random.Random) -> Draw:
    flock = ["white"] * 6 + rng.sample(["orange", "lime", "light_blue", "brown", "black", "pink"], 3)
    return Draw("Sleep in a bed.", lambda events: Advancement("minecraft:adventure/sleep_in_bed"), tuple(sheep(rng, colour, 16, 60) for colour in flock), drawn={"sheep": flock})


LOGS = ("oak_log", "spruce_log", "birch_log", "jungle_log", "acacia_log", "dark_oak_log", "mangrove_log", "cherry_log", "pale_oak_log")
STONES = ("stone", "cobblestone", "deepslate", "cobbled_deepslate")


def mined(blocks: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(f"minecraft.mined:minecraft.{block}" for block in blocks)


def surface(label: str, kind: tuple[str, str], within: int, at_least: int = 1, at_most: int | None = None) -> Surface:
    return Surface(label, kind[0], kind[1], within, at_least, at_most)


NIGHT = Rules(difficulty="easy", time=13000, mobs=False, kit=("minecraft:stone_sword 1", "minecraft:bread 3"), one_life=True)

TASKS = {
    task.name: task
    for task in (
        BenchTask("T1", 300, (surface("leaves", LEAVES, 32, 12),), fixed("Make a crafting table.", lambda: Advancement("minecraft:story/root"))),
        BenchTask("T3", 600, (surface("grass", GRASS, 48, 150),), raw_meat),
        BenchTask("T4", 600, (surface("grass", GRASS, 32, 120),), wool),
        BenchTask("T5", 600, (surface("leaves", LEAVES, 48, 12), surface("stone", STONE, 48, 4)), request),
        BenchTask("T6", 600, (surface("leaves", LEAVES, 64, 60),), waiting_player),
        BenchTask("T7", 600, (surface("grass", GRASS, 32, 120),), zombies, NIGHT, revision=2),
        BenchTask("T8", 300, (surface("grass", GRASS, 20, 60), surface("water", WATER, 24, 0, 0)), pen, revision=3),
        BenchTask("T9a", 900, (Bell("bell", 150, 300),), fixed("Ring the village bell.", lambda: Score(BELL_RING, 1))),
        BenchTask("T9b", 600, (), bell, revision=2),
        BenchTask("T10", 900, (surface("leaves", LEAVES, 32, 12), surface("grass", GRASS, 64, 200)), bed, Rules(difficulty="easy", time=9000, daylight_cycle=True)),
        BenchTask("T11", 900, (surface("leaves", LEAVES, 64, 300),), fixed("Collect as many logs as you can.", lambda: PeakRate(mined(LOGS))), revision=2),
        BenchTask("T12", 900, (surface("stone", STONE, 48, 30), surface("leaves", LEAVES, 48, 12)), fixed("Mine as much stone as you can.", lambda: PeakRate(mined(STONES))), revision=2),
    )
}
