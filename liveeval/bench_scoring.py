"""How a bench task is scored from server state as the run goes (`bench_tasks.py` names one per task). Each verifier is an
`early_game.Scoring`: the runner feeds it the player's position every `poll_s` seconds of play, asks it whether the run is over, and records
its `fields()`. A verifier that needs a scoreboard objective makes it in `prepare` and removes it in `clear`. Nothing here reaches the agent.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from dataclasses import dataclass, field

from liveeval import run
from liveeval.early_game import count_item, has_advancement

NUMBER_WORDS = ("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve")
SCORE = re.compile(r"has (-?\d+) \[")


class Verifier:
    """Defaults for the parts most verifiers do not need."""

    poll_s: float = 1.0

    def prepare(self, rcon, player: str) -> None:
        pass

    def clear(self, rcon) -> None:
        pass


def read_score(rcon, player: str, objective: str) -> int:
    """The player's score, 0 while none is set (vanilla sets none until the first count)."""
    reply = rcon.command(f"scoreboard players get {player} {objective}")
    if found := SCORE.search(reply):
        return int(found.group(1))
    if "none is set" in reply:
        return 0
    raise run.UnexpectedReply(f"the score {objective} of {player} is not in this reply: {reply[:200]}")


@dataclass
class Advancement(Verifier):
    """Done once the player holds `advancement`."""

    advancement: str
    done_at: float | None = None

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        if self.done_at is None and has_advancement(rcon, player, self.advancement):
            self.done_at = round(at, 1)

    def end(self, at: float) -> str | None:
        return "done" if self.done_at is not None else None

    def fields(self) -> dict:
        return {"done": self.done_at is not None, "time_to_done_s": self.done_at, "bench": {}}


@dataclass
class Holds(Verifier):
    """Done once `holder` (the contestant when None) carries at least `at_least` of `items` together, counted as `clear` counts."""

    items: tuple[str, ...]
    at_least: int
    holder: str | None = None
    most: int = 0
    done_at: float | None = None

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        held = sum(count_item(rcon, self.holder or player, item) for item in self.items)
        self.most = max(self.most, held)
        if self.done_at is None and held >= self.at_least:
            self.done_at = round(at, 1)

    def end(self, at: float) -> str | None:
        return "done" if self.done_at is not None else None

    def fields(self) -> dict:
        return {"done": self.done_at is not None, "time_to_done_s": self.done_at, "bench": {"most_held": self.most}}


@dataclass
class Score(Verifier):
    """A statistic counted from the start of the run in a scoreboard objective of its own. Done once it reaches `at_least`; with `exactly`,
    done only when it stands at `at_least` for `quiet_s` seconds, and over as `overshot` once it passes it."""

    criterion: str  # as `scoreboard objectives add` takes it, e.g. minecraft.killed:minecraft.zombie
    at_least: int
    exactly: bool = False
    quiet_s: float = 30.0
    objective: str = "bench_score"
    count: int = 0
    changed_at: float = 0.0
    reached_at: float | None = None
    settled: bool = False  # with `exactly`: the count stood at `at_least` for `quiet_s`

    def prepare(self, rcon, player: str) -> None:
        rcon.command(f"scoreboard objectives remove {self.objective}")
        rcon.command(f"scoreboard objectives add {self.objective} {self.criterion}")

    def clear(self, rcon) -> None:
        rcon.command(f"scoreboard objectives remove {self.objective}")

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        count = read_score(rcon, player, self.objective)
        if count != self.count:
            self.count, self.changed_at = count, round(at, 1)
            if count >= self.at_least and self.reached_at is None:
                self.reached_at = round(at, 1)

    def end(self, at: float) -> str | None:
        if not self.exactly:
            return "done" if self.count >= self.at_least else None
        if self.count > self.at_least:
            return "overshot"
        if self.count == self.at_least and at - self.changed_at >= self.quiet_s:
            self.settled = True
        return "done" if self.settled else None

    def fields(self) -> dict:
        done = self.settled and self.count == self.at_least if self.exactly else self.count >= self.at_least
        return {"done": done, "time_to_done_s": self.reached_at if done else None, "bench": {"count": self.count}}


@dataclass
class Near(Verifier):
    """Done once the player is within `within` blocks of the player `other`."""

    other: str
    within: float
    closest: float | None = None
    done_at: float | None = None

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        distance = math.dist(position, run.read_position(rcon, self.other))
        self.closest = round(distance if self.closest is None else min(self.closest, distance), 1)
        if self.done_at is None and distance <= self.within:
            self.done_at = round(at, 1)

    def end(self, at: float) -> str | None:
        return "done" if self.done_at is not None else None

    def fields(self) -> dict:
        return {"done": self.done_at is not None, "time_to_done_s": self.done_at, "bench": {"closest": self.closest}}


def numbers_in(text: str) -> set[int]:
    """The whole numbers a chat line says, as digits or as words up to twelve."""
    words = re.findall(r"[a-z]+|\d+", text.lower())
    return {int(word) if word.isdigit() else NUMBER_WORDS.index(word) for word in words if word.isdigit() or word in NUMBER_WORDS}


@dataclass
class Answer(Verifier):
    """`asker` asks `question` in chat; the player's first chat line after it is the answer, right when the only number it says is `answer`.
    Lines come from the run's telemetry file (`events`), where every player's chat is in server order."""

    asker: str
    question: str
    answer: int
    events: Callable[[], list[dict]] = field(default=lambda: [])
    asked_at: float | None = None
    said: str | None = None
    answered_at: float | None = None

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        if self.said is not None:
            return
        chat = [event for event in self.events() if event.get("type") == "chat"]
        asked = next((index for index, event in enumerate(chat) if event["player"] == self.asker and event["message"] == self.question), None)
        if asked is None:
            return
        self.asked_at = self.asked_at or round(at, 1)
        if reply := next((event for event in chat[asked + 1 :] if event["player"] == player), None):
            self.said, self.answered_at = reply["message"], round(at, 1)

    def right(self) -> bool:
        return self.said is not None and numbers_in(self.said) == {self.answer}

    def end(self, at: float) -> str | None:
        return None if self.said is None else "done" if self.right() else "answered"

    def fields(self) -> dict:
        return {"done": self.right(), "time_to_done_s": self.answered_at if self.right() else None, "bench": {"asked_s": self.asked_at, "said": self.said, "answer": self.answer}}


WINDOW_S = 300.0


def peak_rate(samples: list[tuple[float, int]], window_s: float = WINDOW_S) -> float:
    """The most counted in any `window_s` of play, per minute: over each pair of samples at most a window apart, the gain divided by the
    whole window, so a short burst is never stretched to a full window's rate (RuneBench's minimum-window rule)."""
    best = 0
    for i, (start, before) in enumerate(samples):
        for at, after in samples[i + 1 :]:
            if at - start > window_s:
                break
            best = max(best, after - before)
    return round(best / (window_s / 60), 3)


@dataclass
class PeakRate(Verifier):
    """A throughput task's score: the sum of `criteria` statistics, sampled every `poll_s`, and its best `window_s` rate (`peak_rate`). Never
    done: the run goes to its cap. The objectives start at zero before play, so the samples start at zero at the run's start: what is counted
    before the first poll still counts."""

    criteria: tuple[str, ...]
    window_s: float = WINDOW_S
    poll_s: float = 5.0
    samples: list[tuple[float, int]] = field(default_factory=lambda: [(0.0, 0)])

    def objectives(self) -> list[str]:
        return [f"bench_rate{index}" for index in range(len(self.criteria))]

    def prepare(self, rcon, player: str) -> None:
        for objective, criterion in zip(self.objectives(), self.criteria, strict=True):
            rcon.command(f"scoreboard objectives remove {objective}")
            rcon.command(f"scoreboard objectives add {objective} {criterion}")

    def clear(self, rcon) -> None:
        for objective in self.objectives():
            rcon.command(f"scoreboard objectives remove {objective}")

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        self.samples.append((round(at, 1), sum(read_score(rcon, player, objective) for objective in self.objectives())))

    def end(self, at: float) -> str | None:
        return None

    def fields(self) -> dict:
        total = self.samples[-1][1] if self.samples else 0
        rate = peak_rate(self.samples, self.window_s)
        return {"done": False, "time_to_done_s": None, "rewards": {"peak_rate": rate}, "bench": {"total": total, "peak_rate_per_min": rate, "samples": self.samples}}
