"""Pure policy: one perception in, one bounded control out."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from agent.schema import Ahead, Perception, Side

PULSE_MS = 250
TURN_DEG = 20.0


class Control(StrEnum):
    FORWARD = "forward"
    JUMP_FORWARD = "jump_forward"
    TURN_LEFT = "turn_left"
    TURN_RIGHT = "turn_right"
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
    Control.BACK_OFF: Pulse(hold=("back",)),
    Control.STOP: Pulse(),
    Control.CLOSE_MENU: Pulse(tap=("close_screen",)),
}

# Which way to turn to face the target. With the target ahead or unseen, scan to the right.
TURN_TOWARD_TARGET = {Side.LEFT: Control.TURN_LEFT, Side.RIGHT: Control.TURN_RIGHT}
SEARCH = Control.TURN_RIGHT


# Rows are checked top to bottom; the first match wins. Safety rows come first.
def choose(p: Perception) -> Control:
    if p.menu_open:
        return Control.CLOSE_MENU
    if p.hostile is Side.AHEAD:
        return Control.BACK_OFF
    if p.danger_ahead:
        return TURN_TOWARD_TARGET.get(p.target, SEARCH)
    if p.ahead is Ahead.STEP:
        return Control.JUMP_FORWARD
    if p.target is Side.AHEAD:
        return Control.FORWARD
    return TURN_TOWARD_TARGET.get(p.target, SEARCH)
