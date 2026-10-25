"""What the evaluator does to a running agent at set times: a user message on its stdin (`Message`), or SIGKILL to its process group
followed by `reconcile` (`Kill`), an intended crash scored as an expected end, not a failed run.

    python -m liveeval cliff_ledge:0 --task reach --message-at "30:Stop the running work now." --kill-at 60

The times are seconds of play after the contestant started, as the scored times are, and a step is taken at the first poll at or after its
time. A plan is the planned steps in time order; a kill ends the run, so nothing may come after it. The agent sees a message as any other user
message, and nothing of the plan: the plan is the evaluator's, in the trial description and the result.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, Protocol

from liveeval import run_record


class Steerable(Protocol):
    def send(self, text: str) -> bool:
        """Gives the agent `text` as a user message. False when it had already exited."""
        ...

    def kill(self) -> run_record.Reconcile:
        """SIGKILL to the agent's process group, then `reconcile` of its run."""
        ...


@dataclass(frozen=True)
class Message:
    at_s: float
    text: str
    kind: Literal["message"] = "message"

    def __post_init__(self) -> None:
        if not self.text.strip() or "\n" in self.text or "\r" in self.text:
            raise ValueError(f"a message is one line of text, not {self.text!r}: the agent reads each line of its stdin as one")

    def planned(self) -> run_record.Intervention:
        return run_record.Intervention(kind=self.kind, at_s=self.at_s, text=self.text)

    def take(self, agent: Steerable, at: float) -> run_record.Sent:
        return run_record.Sent(**self.planned(), sent_s=round(at, 1), delivered=agent.send(self.text))


@dataclass(frozen=True)
class Kill:
    at_s: float
    kind: Literal["kill"] = "kill"

    def planned(self) -> run_record.Intervention:
        return run_record.Intervention(kind=self.kind, at_s=self.at_s)

    def take(self, agent: Steerable, at: float) -> run_record.Sent:
        return run_record.Sent(**self.planned(), sent_s=round(at, 1), signal="SIGKILL", reconcile=agent.kill())


Step = Message | Kill


def plan(messages: list[Message], kill: Kill | None) -> tuple[Step, ...]:
    """The steps in time order. Raises ValueError for a time below 0 or a message at or after the kill."""
    steps = sorted(messages, key=lambda message: message.at_s)
    if any(step.at_s < 0 for step in [*steps, *([kill] if kill else [])]):
        raise ValueError("a step's time is seconds of play, 0 or more")
    if kill is not None and steps and steps[-1].at_s >= kill.at_s:
        raise ValueError(f"the kill at {kill.at_s:g} s ends the run: a message at {steps[-1].at_s:g} s would never be sent")
    return (*steps, *([kill] if kill else []))


def parse_message(text: str) -> Message:
    """`SECONDS:TEXT`, as `--message-at` takes it."""
    seconds, _, words = text.partition(":")
    try:
        return Message(float(seconds), words)
    except ValueError as error:
        raise ValueError(f"--message-at takes SECONDS:TEXT, not {text!r}: {error}") from error


@dataclass
class Interventions:
    """A run's plan as it is carried out: `due` takes each step whose time has come, and `sent` keeps what each did."""

    agent: Steerable | None
    steps: tuple[Step, ...]
    sent: list[run_record.Sent] = field(default_factory=list)

    def due(self, at: float) -> bool:
        """Takes every step due by `at`. True once the agent was killed, which ends the run."""
        while len(self.sent) < len(self.steps) and self.steps[len(self.sent)].at_s <= at:
            step = self.steps[len(self.sent)]
            self.sent.append(step.take(self.agent, at))
            if isinstance(step, Kill):
                return True
        return False
