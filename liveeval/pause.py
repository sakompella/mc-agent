"""The game stops while the agent waits out a model rate limit.

The agent never touches RCON. While it waits out a refusal it releases every key and writes a `rate-limit-wait` line to its
pause events file (`ProgrammingAgent.pause_events`), and a `rate-limit-resume` line when the wait is over. The evaluator follows those lines and
freezes the server's ticks for the time between (`tick freeze`, `tick unfreeze`), so the world does not move on while the agent cannot
act. Paused time is left out of the scored times and reported as `paused_s`.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

FREEZE, UNFREEZE = "tick freeze", "tick unfreeze"


@dataclass
class Pauses:
    """Follows the agent's `events` file. `mark` puts the freeze into the run's world-change record before the server is frozen and takes it
    out after it is unfrozen, so a restore after a crash unfreezes it. `spans` are the paused times in seconds after `started` on `clock`."""

    events: Path
    mark: Callable[[bool], None]
    clock: Callable[[], float]
    started: float = field(init=False)
    spans: list[tuple[float, float]] = field(default_factory=list)
    since: float | None = None
    waiting: bool = False
    read: int = 0

    def __post_init__(self) -> None:
        self.started = self.clock()

    def poll(self, rcon) -> None:
        """Reads the lines the agent wrote since the last poll and freezes or unfreezes the server when they leave it paused or not. A wait and
        its resume within one poll change nothing."""
        self._follow()
        if self.waiting and self.since is None:
            self.mark(True)
            self.since = self.clock() - self.started  # before the freeze, whose reply a Ctrl-C may cut after the server took it
            rcon.command(FREEZE)
        elif not self.waiting:
            self.end(rcon)

    def unresumed(self) -> bool:
        """Whether the agent's lines, read to the end, leave a wait that never resumed. A run with one is not a valid score (#80)."""
        self._follow()
        return self.waiting

    def end(self, rcon) -> None:
        """Unfreezes the server if it may be frozen. Every way a run ends calls it, over a new connection: the polling one may be cut."""
        if self.since is None:
            return
        rcon.command(UNFREEZE)
        self.mark(False)
        self.spans.append((self.since, self.clock() - self.started))
        self.since = None

    def paused_s(self) -> float:
        return sum(end - start for start, end in self.spans)

    def unpaused(self, t: float) -> float:
        """`t` seconds after the start, less the time paused before it: the time the agent could play."""
        still = [(self.since, t)] if self.since is not None else []
        return t - sum(max(0.0, min(t, end) - start) for start, end in self.spans + still)

    def _follow(self) -> None:
        for line in self._new_lines():
            if line.get("kind") == "rate-limit-wait":
                self.waiting = True
            elif line.get("kind") == "rate-limit-resume":
                self.waiting = False

    def _new_lines(self) -> list[dict]:
        if not self.events.exists():
            return []
        with self.events.open("rb") as file:
            file.seek(self.read)
            text = file.read()
        whole = text[: text.rfind(b"\n") + 1]
        self.read += len(whole)
        return [json.loads(line) for line in whole.splitlines() if line.strip()]
