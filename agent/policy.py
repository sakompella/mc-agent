"""Pure policy: (state, perception) -> (state, control). The state only tracks a detour."""

from __future__ import annotations

from dataclasses import dataclass, replace
from enum import StrEnum

from agent.schema import Ahead, Perception, Side

PULSE_MS = 250
TURN_DEG = 20.0
STRAFE_STEPS = 4  # pulses before the first re-check
RETRY_STEPS = 8  # after the first side fails: back across, then as far again on the other side


class Control(StrEnum):
    FORWARD = "forward"
    JUMP_FORWARD = "jump_forward"
    TURN_LEFT = "turn_left"
    TURN_RIGHT = "turn_right"
    STRAFE_LEFT = "strafe_left"
    STRAFE_RIGHT = "strafe_right"
    BACK_OFF = "back_off"
    STOP = "stop"
    CLOSE_MENU = "close_menu"


@dataclass(frozen=True)
class Pulse:
    """The bridge request for one control. Held keys expire after `hold_ms` on their own."""

    hold: tuple[str, ...] = ()
    tap: tuple[str, ...] = ()
    yaw_deg: float = 0.0
    hold_ms: int = PULSE_MS

    def request(self) -> dict:
        body: dict = {"release_all": True}  # a pulse replaces whatever the last one held
        if self.hold:
            body |= {"hold": list(self.hold), "hold_ms": self.hold_ms}
        if self.tap:
            body["tap"] = list(self.tap)
        if self.yaw_deg:
            body["look"] = {"yaw_deg": self.yaw_deg}
        return body


PULSES: dict[Control, Pulse] = {
    Control.FORWARD: Pulse(hold=("forward",)),
    Control.JUMP_FORWARD: Pulse(hold=("forward", "jump"), hold_ms=300),
    Control.TURN_LEFT: Pulse(yaw_deg=-TURN_DEG),
    Control.TURN_RIGHT: Pulse(yaw_deg=TURN_DEG),
    Control.STRAFE_LEFT: Pulse(hold=("left",)),
    Control.STRAFE_RIGHT: Pulse(hold=("right",)),
    Control.BACK_OFF: Pulse(hold=("back",)),
    Control.STOP: Pulse(),
    Control.CLOSE_MENU: Pulse(tap=("close_screen",)),
}


class Strafe(StrEnum):
    LEFT = "left"
    RIGHT = "right"

    @property
    def other(self) -> Strafe:
        return Strafe.RIGHT if self is Strafe.LEFT else Strafe.LEFT

    @property
    def control(self) -> Control:
        return Control.STRAFE_LEFT if self is Strafe.LEFT else Control.STRAFE_RIGHT


@dataclass(frozen=True)
class Approach:
    """Walking toward the target."""


@dataclass(frozen=True)
class Detour:
    """Sidestepping a blocked path. Each strafe pulse uses one step."""

    side: Strafe
    steps_left: int
    retries_left: int = 1

    def next_attempt(self) -> Detour | GaveUp:
        if self.retries_left == 0:
            return GaveUp()
        return Detour(self.side.other, RETRY_STEPS, self.retries_left - 1)


@dataclass(frozen=True)
class GaveUp:
    """Both sides stayed blocked. Stops for good."""


State = Approach | Detour | GaveUp

# Which way to turn to face the target. With the target ahead or unseen, scan to the right.
TURN_TOWARD_TARGET = {Side.LEFT: Control.TURN_LEFT, Side.RIGHT: Control.TURN_RIGHT}
SEARCH = Control.TURN_RIGHT
DEFAULT_DETOUR_SIDE = Strafe.RIGHT


def first_detour_side(p: Perception) -> Strafe:
    """The target's side if seen, else a fixed side; never toward a hostile mob."""
    side = Strafe(p.target.value) if p.target in (Side.LEFT, Side.RIGHT) else DEFAULT_DETOUR_SIDE
    return side.other if p.hostile == side.value else side


def approach(p: Perception) -> Control:
    if p.ahead is Ahead.STEP:
        return Control.JUMP_FORWARD
    if p.target is Side.AHEAD:
        return Control.FORWARD
    return TURN_TOWARD_TARGET.get(p.target, SEARCH)


# Rows are checked top to bottom; the first match wins. Safety rows come first.
def choose(state: State, p: Perception) -> tuple[State, Control]:
    if p.menu_open:
        return state, Control.CLOSE_MENU
    if isinstance(state, GaveUp):
        return state, Control.STOP
    if p.hostile is Side.AHEAD:
        return state, Control.BACK_OFF
    if p.arrived:
        return state, Control.STOP
    if isinstance(state, Detour) and state.steps_left == 0:
        state = state.next_attempt() if p.danger_ahead else Approach()
        if isinstance(state, GaveUp):
            return state, Control.STOP
    if isinstance(state, Approach) and p.danger_ahead:
        state = Detour(first_detour_side(p), STRAFE_STEPS)
    if isinstance(state, Detour):
        side = state.side.other if p.hostile == state.side.value else state.side
        state = replace(state, side=side, steps_left=state.steps_left - 1)
        return state, side.control
    return state, approach(p)
