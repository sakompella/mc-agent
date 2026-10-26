"""What the evaluator does to a running agent at a set time: SIGKILL to its process group followed by `reconcile` (`Kill`), an intended
crash scored as an expected end, not a failed run.

    python -m liveeval cliff_ledge:0 --task reach --kill-at 60

The time is seconds of play after the contestant started, as the scored times are, and the kill is taken at the first poll at or after it.
The agent sees nothing of the plan: the plan is the evaluator's, in the trial description and the result.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal, Protocol

from liveeval import run_record


class Killable(Protocol):
    def kill(self) -> run_record.Reconcile:
        """SIGKILL to the agent's process group, then `reconcile` of its run."""
        ...


@dataclass(frozen=True)
class Kill:
    at_s: float
    kind: Literal["kill"] = "kill"

    def __post_init__(self) -> None:
        if self.at_s < 0:
            raise ValueError("a kill's time is seconds of play, 0 or more")

    def planned(self) -> run_record.Intervention:
        return run_record.Intervention(kind=self.kind, at_s=self.at_s)

    def take(self, agent: Killable, at: float) -> run_record.Sent:
        return run_record.Sent(**self.planned(), sent_s=round(at, 1), signal="SIGKILL", reconcile=agent.kill())


def plan(kill: Kill | None) -> tuple[Kill, ...]:
    """The planned steps: the kill, if there is one."""
    return (kill,) if kill else ()


@dataclass
class Interventions:
    """A run's plan as it is carried out: `due` takes the kill once its time has come, and `sent` keeps what it did."""

    agent: Killable | None
    steps: tuple[Kill, ...]
    sent: list[run_record.Sent] = field(default_factory=list)

    def due(self, at: float) -> bool:
        """Takes the kill if it is due by `at`. True once the agent was killed, which ends the run."""
        if len(self.sent) < len(self.steps) and self.steps[len(self.sent)].at_s <= at:
            self.sent.append(self.steps[len(self.sent)].take(self.agent, at))
            return True
        return False
