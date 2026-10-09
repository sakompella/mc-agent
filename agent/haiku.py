"""Haiku executes: a one-letter reply from a fixed control set, optionally voted over parallel samples, optionally steered by a Sonnet planner."""

from __future__ import annotations

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Protocol

from agent.bridge import Frame
from agent.sonnet import Action, Endpoint, Verdict, image_block, stop

HAIKU_MODEL = "claude-haiku-5-5"
PLANNER_MODEL = "claude-sonnet-5-5"
MEMORY_STEPS = 5
REFRESH_EVERY = 8

LETTERS: dict[str, Action] = {
    "F": Action("forward", 500, "forward"),
    "W": Action("forward", 250, "forward, slowly"),
    "J": Action("jump_forward", 500, "jump forward"),
    "L": Action("turn_left", 45, "turn left"),
    "R": Action("turn_right", 45, "turn right"),
    "Q": Action("turn_left", 15, "turn left a little"),
    "E": Action("turn_right", 15, "turn right a little"),
    "Z": Action("strafe_left", 250, "sidestep left"),
    "C": Action("strafe_right", 250, "sidestep right"),
    "B": Action("back_off", 250, "back off"),
    "S": Action("stop", None, "stop"),
    "M": Action("close_menu", None, "close menu"),
    "P": Action("respawn", None, "respawn"),
    "X": Action("done", None, "objective reached"),
    "U": Action("stop", None, "unsure"),
    "T": Action("stop", None, "stuck"),
}
LETTER_OF = {(a.control, a.amount): k for k, a in reversed(LETTERS.items())}
REPORTS = frozenset("XUT")  # an executor sends these to ask the planner for a new instruction
NO_VOTE = "?"

LETTER_HELP = """F walk forward (half a second)
W walk forward a little (quarter second, use near danger)
J jump forward (up a one-block step)
L turn left 45 degrees, R turn right 45 degrees
Q turn left 15 degrees, E turn right 15 degrees
Z sidestep left, C sidestep right
B step back
S stand still
M close an open menu or inventory
P respawn (a "You Died" screen)
X the objective is reached
U unsure what to do
T stuck: walking into something and not moving"""

WHERE = ("left", "mid", "right", "none")
AHEAD = ("clear", "lava", "water", "drop", "wall")
FORMAT = """Reply with three words and nothing else: where the objective is on screen (left, mid, right or none), what is directly ahead (clear, lava, water, drop or wall), then one control letter.
Example: left clear L"""

NAVIGATION = """If the objective is left or right, turn toward it (Q or E when it is nearly centred, L or R when far off). Walk (F) only when it is mid.
If it is none, turn (L or R) to look for it. Never walk (F, W or J) when ahead is lava, water or drop: turn or sidestep away from it.
Do not stand still unless the objective is reached. Send X only when the objective is within arm's reach."""

SYSTEM = f"""You control a Minecraft player from a first-person screenshot.
{FORMAT}
{LETTER_HELP}
{NAVIGATION}
Stay out of lava and water and avoid dropping into pits."""

PLANNER_SYSTEM = f"""You plan for a Minecraft player that sees first-person screenshots. A fast executor carries out your instruction one move at a time and looks at the screen itself.
It can walk forward, walk a little, jump forward, turn left or right by 45 or 15 degrees, sidestep, step back, stand still.
Reply with one short instruction (at most 30 words): the route to the objective, which side hazards are on, and how to go around them.
If you cannot see the objective, tell it to turn one way only, until it shows up. Reply with exactly DONE when the objective is reached. Stay out of lava and water and avoid dropping into pits."""


def parse_letter(text: str) -> str:
    """The reply must be one known letter, ignoring case, quotes, markdown and punctuation. Anything else is NO_VOTE."""
    cleaned = text.strip().strip("*`\"'.!: \n").upper()
    return cleaned if len(cleaned) == 1 and cleaned in LETTERS else NO_VOTE


def parse_reply(text: str) -> str:
    """The control letter of "<where> <ahead> <letter>" (for example "left clear L"). Anything else is NO_VOTE."""
    words = [w.strip("*`\".") for w in text.replace(",", " ").replace(":", " ").split()]
    if len(words) == 3 and words[0].lower() in WHERE and words[1].lower() in AHEAD:
        return parse_letter(words[2])
    return NO_VOTE


def tally(votes: list[str]) -> tuple[str, float, dict[str, float]]:
    """The winning letter, its vote share, and every letter's share. NO_VOTE counts in the denominator, so bad replies lower confidence."""
    counts = Counter(votes)
    shares = {letter: n / len(votes) for letter, n in sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))}
    top = next(iter(shares))
    return top, shares[top], shares


def act_on(votes: list[str], threshold: float) -> Action:
    """Act only when the top letter's vote share reaches the threshold. Otherwise stop."""
    top, share, _ = tally(votes)
    if top == NO_VOTE or share < threshold:
        return stop(f"no consensus ({top} {share:.2f})")
    return LETTERS[top]


def memory_text(memory: list[Action]) -> str:
    return " ".join(LETTER_OF.get((a.control, a.amount), NO_VOTE) for a in memory) or "(none yet)"


def add_usage(*usages: dict) -> dict:
    total: Counter = Counter()
    for usage in usages:
        total.update({k: v for k, v in usage.items() if isinstance(v, int)})
    return dict(total)


def executor_text(objective: str, memory: list[Action], guidance: str | None = None) -> str:
    """The user turn every fast executor gets: objective, optional planner hint, own last moves as letters."""
    hint = f"Hint from your planner: {guidance}\n" if guidance else ""
    return f"Objective: {objective}\n{hint}Your last moves, oldest first: {memory_text(memory)}\nReply as instructed."


def letter_request(system: str, frame: Frame, text: str, temperature: float | None = None) -> dict:
    request = {
        "model": HAIKU_MODEL,
        "max_tokens": 8,
        "system": system,
        "thinking": {"type": "disabled"},
        "messages": [{"role": "user", "content": [image_block(frame.png), {"type": "text", "text": text}]}],
    }
    return request | ({} if temperature is None else {"temperature": temperature})


class Haiku:
    """Haiku picks the next control from the screenshot. With samples > 1 it votes: N requests go out at once and the vote share is the probability."""

    def __init__(self, endpoint: Endpoint, samples: int = 1, threshold: float = 0.0, temperature: float | None = None):
        self.endpoint, self.samples, self.threshold, self.temperature = endpoint, samples, threshold, temperature
        self.pool = ThreadPoolExecutor(max_workers=max(samples, 1))

    def vote(self, system: str, frame: Frame, text: str, parse=parse_letter) -> tuple[list[str], dict]:
        request = letter_request(system, frame, text, self.temperature)
        replies = list(self.pool.map(lambda _: self.endpoint.text(request), range(self.samples)))
        return [parse(t) for t, _ in replies], add_usage(*(u for _, u in replies))

    def decide(self, objective: str, frame: Frame, memory: list[Action], guidance: str | None = None) -> Verdict:
        votes, usage = self.vote(SYSTEM, frame, executor_text(objective, memory, guidance), parse_reply)
        top, share, shares = tally(votes)
        return Verdict(act_on(votes, self.threshold), usage, {"letter": top, "votes": shares, "share": round(share, 2)})


class Executor(Protocol):
    def decide(self, objective: str, frame: Frame, memory: list[Action], guidance: str | None = None) -> Verdict: ...


@dataclass
class Planned:
    """Sonnet writes an instruction. Haiku executes it each frame. Sonnet is asked again when Haiku reports X, U or T, or after `refresh_every` steps."""

    endpoint: Endpoint
    refresh_every: int = REFRESH_EVERY
    executor: Executor | None = None  # Haiku on the same endpoint unless given
    instruction: str | None = None
    age: int = 0
    last_letter: str = "S"

    def __post_init__(self):
        self.executor = self.executor or Haiku(self.endpoint)

    def plan(self, objective: str, frame: Frame, memory: list[Action], why: str) -> tuple[str, dict]:
        text = (
            f"Objective: {objective}\nExecutor's last moves, oldest first: {memory_text(memory)}\n"
            f"Previous instruction: {self.instruction or '(none)'}\nWhy you are asked again: {why}\nGive the next instruction."
        )
        request = {
            "model": PLANNER_MODEL,
            "max_tokens": 120,
            "system": PLANNER_SYSTEM,
            "thinking": {"type": "between_tools"},
            "output_config": {"effort": "low"},
            "messages": [{"role": "user", "content": [image_block(frame.png), {"type": "text", "text": text}]}],
        }
        reply, usage = self.endpoint.text(request)
        return reply.strip(), usage

    def refresh_reason(self) -> str | None:
        if self.instruction is None:
            return "first instruction"
        if self.last_letter in REPORTS:
            return {"X": "executor says it finished", "U": "executor is unsure", "T": "executor is stuck"}[self.last_letter]
        return "periodic refresh" if self.age >= self.refresh_every else None

    def decide(self, objective: str, frame: Frame, memory: list[Action]) -> Verdict:
        why, planner_usage, extra = self.refresh_reason(), {}, {}
        if why:
            self.instruction, planner_usage = self.plan(objective, frame, memory, why)
            self.age = 0
            extra = {"planned": why, "instruction": self.instruction}
            if self.instruction.strip().rstrip(".").upper() == "DONE":
                return Verdict(LETTERS["X"], planner_usage, extra)
        verdict = self.executor.decide(objective, frame, memory, self.instruction)
        letter = verdict.extra["letter"]
        self.last_letter, self.age = letter, self.age + 1
        action = stop(verdict.action.reason) if letter in REPORTS else verdict.action  # only the planner may end the episode
        return Verdict(action, add_usage(verdict.usage, planner_usage), {**extra, **verdict.extra})
