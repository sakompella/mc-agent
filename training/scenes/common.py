"""What every scene is made of: tool calls, assistant steps, the messages of the run, and the state lines the harness appends."""

import json
import math
import random
from dataclasses import dataclass, field

PLAYERS = ("lamo", "lamo_b", "lamo_c", "lamo_d")
ANIMALS = ("cow", "sheep", "pig", "chicken")
PLURAL = {"cow": "cows", "sheep": "sheep", "pig": "pigs", "chicken": "chickens"}
WOODS = ("oak", "birch", "spruce", "jungle", "acacia", "dark_oak")
HEADINGS = (
    "ahead",
    "ahead-right",
    "right",
    "behind-right",
    "behind",
    "behind-left",
    "left",
    "ahead-left",
)
COMPASS = (
    "south",
    "south-west",
    "west",
    "north-west",
    "north",
    "north-east",
    "east",
    "south-east",
)


@dataclass(frozen=True)
class Call:
    """One tool call of an assistant step: a tool of the main loop and its arguments."""

    tool: str
    args: dict


@dataclass(frozen=True)
class Step:
    """One assistant message, the tool results that answer its calls (one each), and the message that arrived before it, if any."""

    thinking: str
    text: str = ""
    calls: tuple[Call, ...] = ()
    results: tuple[str, ...] = ()
    before: str | None = None


@dataclass(frozen=True)
class Scene:
    """One synthetic conversation: what it teaches, the first message of the run, the steps, the doc phrases it rests on, and the player and teammates when it needs them."""

    topic: str
    name: str
    objective: str
    seconds: int
    steps: tuple[Step, ...]
    anchors: tuple[tuple[str, str], ...] = ()
    player: str | None = None
    team: tuple[str, ...] = ()


def many(count: int, kind: str) -> str:
    """A count of an animal in words: `1 cow`, `3 cows`."""
    return f"{count} {kind if count == 1 else PLURAL[kind]}"


def fill(template: str, **values: object) -> str:
    """`template` with each `{{name}}` replaced: TypeScript keeps its own braces."""
    for name, value in values.items():
        template = template.replace("{{" + name + "}}", str(value))
    if "{{" in template:
        raise ValueError(f"unfilled placeholder in: {template[:80]}")
    return template


def compass(yaw: float) -> str:
    """The facing word of a yaw, as mcsdk's `compass`: eight sectors of 45 degrees centred on south (0); an edge goes to its higher-yaw side."""
    return COMPASS[math.floor((yaw + 22.5) / 45) % 8]


def heading(turn_yaw: float) -> str:
    """The `around` heading of a turn's yaw, as mcsdk's `headingOf`: an edge goes to the sector farther from ahead."""
    sector = math.floor((abs(turn_yaw) + 22.5) / 45)
    index = 8 - sector if turn_yaw < 0 and sector not in (0, 4) else sector
    return HEADINGS[index] if index < 8 else "behind"


def wrap(yaw: float) -> float:
    """A yaw wrapped as `aim` wraps it: -180 up to but not including 180."""
    return (yaw + 180) % 360 - 180


def rough(blocks: float) -> int:
    """A distance as the state text says an entity's: whole blocks up to 3, then the nearest even number."""
    return round(blocks) if blocks <= 3 else 2 * round(blocks / 2)


@dataclass
class View:
    """What the state lines say: the lines `core.state()` gives, in their order, with the reads a scene needs."""

    yaw: float = 0.0
    pitch: float = 0.0
    health: int = 20
    hunger: int = 20
    screen: str = "game"
    crosshair: tuple[str, int] | None = None
    nearby: list[str] = field(default_factory=list)
    ground: str | None = None
    around: list[str] = field(default_factory=list)
    hotbar: list[tuple[str, int]] = field(default_factory=list)
    selected: int = 0
    inventory: list[tuple[str, int]] = field(default_factory=list)

    def text(self) -> str:
        cross = (
            "crosshair: nothing in reach"
            if self.crosshair is None
            else f"crosshair: {self.crosshair[0]}, {self.crosshair[1]} block{'' if self.crosshair[1] == 1 else 's'}"
        )
        stacks = [
            f"{slot + 1}: {name}{f' x{count}' if count > 1 else ''}"
            for slot, (name, count) in enumerate(self.hotbar)
            if count > 0
        ]
        empty = self.selected >= len(self.hotbar) or self.hotbar[self.selected][1] == 0
        lines = [
            f"screen {self.screen}; health {self.health}/20, hunger {self.hunger}/20, armor 0, xp level 0",
            f"camera yaw {self.yaw:.1f} ({compass(self.yaw)}) pitch {self.pitch:.1f}; {cross}",
            f"nearby: {', '.join(self.nearby)}" if self.nearby else None,
            f"ground {self.ground}" if self.ground else None,
            f"around: {', '.join(self.around)}" if self.around else None,
            f"hotbar, slot {self.selected + 1} selected{' (empty)' if empty else ''}: {', '.join(stacks) or 'empty'}"
            if self.screen == "game"
            else f"hotbar: {', '.join(stacks) or 'empty'}",
            f"inventory (as E shows it): {', '.join(f'{name} x{count}' if count > 1 else name for name, count in self.inventory)}"
            if self.inventory
            else None,
        ]
        return "\n".join(line for line in lines if line is not None)


def play_clock(seconds: int) -> str:
    """A play time as the messages say it: `1:48:30`."""
    return f"{seconds // 3600}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"


# What a scene's state header holds until the run's clock puts the play time elapsed and left in it (`Clock.timed`).
STATE_TIME = "\0state-time\0"


class Clock:
    """The time and play time each message of a run starts with, moving on as the run goes, and the run's time limit, which `run_started` sets."""

    def __init__(self, rng: random.Random):
        self.start = rng.randrange(8 * 3600, 22 * 3600)
        self.elapsed = 0
        self.limit = 0
        self.rng = rng

    def stamp(self, text: str, advance: tuple[int, int] = (0, 0)) -> str:
        self.elapsed += self.rng.randint(*advance) if advance != (0, 0) else 0
        now = self.start + self.elapsed
        return f"[{now // 3600 % 24:02d}:{now // 60 % 60:02d}:{now % 60:02d} UTC, {play_clock(self.elapsed)} elapsed] {text}"

    def timed(self, result: str) -> str:
        """A tool result with the play time elapsed and left in its state header, as the harness writes it."""
        return result.replace(
            STATE_TIME,
            f"{play_clock(self.elapsed)} elapsed, {play_clock(max(0, self.limit - self.elapsed))} left",
        )


def run_started(clock: Clock, objective: str, seconds: int) -> str:
    clock.limit = seconds
    minutes = seconds // 60
    limit = (
        f"{minutes} minute{'s' if minutes != 1 else ''}"
        if seconds % 60 == 0
        else f"{seconds} seconds"
    )
    return clock.stamp(
        f"Objective: {objective}\n\nThe run has started. Its time limit is {limit} of play."
    )


def wrote(path: str) -> str:
    return f"Successfully wrote to {path}"


def bash_answer(bash_id: int, output: str, view: View | None, code: int = 0) -> str:
    """A bash call's answer for a command that ended within the wait, with the state lines when the state changed; `Clock.timed` fills in their header's time."""
    tail = output if output.endswith("\n") or output == "" else output + "\n"
    text = f"exit code {code}. Output (/work/.bash/{bash_id}.log):\n{tail}"
    return text if view is None else f"{text}\n\nState ({STATE_TIME}): {view.text()}"


def _number(value: float) -> float | int:
    """A number as JavaScript prints it: no `.0` on a whole one."""
    return int(value) if float(value).is_integer() else value


def status_step(view: View, thinking: str, text: str) -> Step:
    """A first step that runs the example `code/status.ts`, whose answer carries the state lines: what the player holds and where it faces."""
    shown = json.dumps(
        {
            "screen": {"id": 1, "kind": "game"},
            "hud": {
                "health": view.health,
                "hunger": view.hunger,
                "armor": 0,
                "xpLevel": 0,
            },
            "camera": {"pitch": _number(view.pitch), "yaw": _number(view.yaw)},
        },
        separators=(",", ":"),
    )
    return Step(
        thinking=thinking,
        text=text,
        calls=(Call("bash", {"command": "bun run code/status.ts"}),),
        results=(bash_answer(1, shown, view),),
    )


def write_and_run(
    path: str, source: str, bash_id: int, output: str, view: View | None, code: int = 0
) -> tuple[tuple[Call, ...], tuple[str, ...]]:
    """The calls of a step that writes a program and runs it, in one reply, and their answers."""
    calls = (
        Call("write", {"path": path, "content": source}),
        Call("bash", {"command": f"bun run {path}"}),
    )
    return calls, (wrote(path), bash_answer(bash_id, output, view, code))


SAY = """import { mcsdk } from "mcsdk";

const said = await mcsdk.core.say({{text}});

if (said.isErr()) throw new Error(`say: ${said.error.kind}`);
"""


def say_program(text: str) -> str:
    """A program that says `text` in public chat, checking the result."""
    return fill(SAY, text=json.dumps(text))
