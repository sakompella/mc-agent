"""The reach task: walk to the gold block of a `cliff_ledge` scene, played by the programming agent or a human with `early_game.run_task`.

    python -m liveeval cliff_ledge:<seed> --task reach [--stall-seconds N] [--seconds N]

The objective is "Walk to the gold block." and nothing of the scene. The evaluator reads the player's position over RCON every `POLL_S`
(`Reach.poll`). The task is done once the feet stay at ground level within `REACHED_WITHIN` of the gold's centre for `ARRIVAL_HOLD_S`; its
time is the first sample of that stay. Progress is any new least distance from the feet to the centre of the gold's top face, so slow steady
walking counts and so does climbing out of the pit, while standing, jumping on the spot or going back and forth does not; a run with none for
`stall_s` seconds of play ends as `stalled`. The reported distances are on the ground plane. A fall is a drop more than 1.5 blocks below the
ground (`Scene.fell`) until the feet are back at ground level, so one fall into the pit is one however often the player jumps in it.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Literal

from liveeval import run_record
from liveeval.scene import Scene

POLL_S = 0.2
REACHED_WITHIN = 2.5  # blocks from the gold's centre: the evaluator's "reached" that scene.py's layouts are drawn for
ARRIVAL_HOLD_S = 1.0
STALL_S = 60.0  # long enough for the agent to read its SDK and write a first program before it moves
VERIFIER_REVISION = 2  # bump when how arrival, progress or a fall is seen changes


@dataclass(frozen=True)
class ReachTask:
    stall_s: float = STALL_S
    name: str = "reach"
    objective: str = "Walk to the gold block."
    seconds: int = 180  # the default time cap

    @property
    def verifier(self) -> str:
        return f"reach-{run_record.digest([VERIFIER_REVISION, POLL_S, REACHED_WITHIN, ARRIVAL_HOLD_S, self.stall_s])}"


@dataclass
class Reach:
    """One run's reach score, fed a position sample at each poll, in seconds of play after the start."""

    scene: Scene
    task: ReachTask
    poll_s: float = POLL_S
    distances: list[float] = field(default_factory=list)
    best: float = math.inf  # the least distance to the gold's top face so far
    progress_s: float = 0.0
    arriving_s: float | None = None
    arrived_s: float | None = None
    falls: int = 0
    down: bool = False

    @property
    def verifier(self) -> str:
        return self.task.verifier

    def poll(self, rcon, player: str, at: float, position: tuple[float, float, float]) -> None:
        x, y, z = position
        distance = math.dist((x, z), self.scene.target)
        self.distances.append(distance)
        to_top = math.dist((x, y, z), (self.scene.target[0], self.scene.ground_y, self.scene.target[1]))
        if to_top < self.best:
            self.best, self.progress_s = to_top, at
        fell = self.scene.fell(y) or (self.down and not self.scene.back_on_ground(y))
        self.falls += fell and not self.down
        self.down = fell
        if distance <= REACHED_WITHIN and self.scene.back_on_ground(y):
            self.arriving_s = at if self.arriving_s is None else self.arriving_s
            if self.arrived_s is None and at - self.arriving_s >= ARRIVAL_HOLD_S:
                self.arrived_s = self.arriving_s
        else:
            self.arriving_s = None

    def end(self, at: float) -> Literal["done", "stalled"] | None:
        if self.arrived_s is not None:
            return "done"
        return "stalled" if at - self.progress_s >= self.task.stall_s else None

    def fields(self) -> dict:
        """The verifier's fields: `done` and `time_to_done_s` as an early-game run has them, no milestones, and `reach`. The distances are
        None when Ctrl-C came before the first sample."""
        start, least, final = (round(d, 1) for d in (self.distances[0], min(self.distances), self.distances[-1])) if self.distances else (None, None, None)
        return {
            "done": self.arrived_s is not None,
            "time_to_done_s": None if self.arrived_s is None else round(self.arrived_s, 1),
            "milestones": {},
            "reach": run_record.ReachScore(start_distance=start, min_distance=least, final_distance=final, last_progress_s=round(self.progress_s, 1), falls=self.falls, stall_s=self.task.stall_s),
        }
