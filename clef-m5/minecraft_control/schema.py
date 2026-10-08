"""Clef question schemas for Minecraft control.

Two ways to ask for the next ~300 ms of control:

* BUNDLED: one `choice` question whose options are whole control states.
* MULTI_AXIS: several `choice` questions (one per control axis) answered jointly
  in one forward pass.

`multi_axis_to_bundled` maps a multi-axis answer onto the bundled vocabulary so both
representations can be scored against the same labels.
"""

from __future__ import annotations

HORIZON = "approximately the next 300 milliseconds"

BUNDLED_ACTIONS: dict[str, str] = {
    "forward": "Continue straight forward",
    "forward_left": "Move forward while turning the view left",
    "forward_right": "Move forward while turning the view right",
    "strafe_left": "Step sideways to the left without turning",
    "strafe_right": "Step sideways to the right without turning",
    "jump_forward": "Jump while moving forward",
    "backward": "Move backward",
    "stop": "Stop and stand still",
    "close_menu": "Close the open inventory, crafting or other menu screen",
}


def bundled_questions(actions: dict[str, str] = BUNDLED_ACTIONS) -> dict:
    return {
        "action": {
            "type": "choice",
            "instructions": f"Choose the best player control for {HORIZON}.",
            "criteria": dict(actions),
        }
    }


MULTI_AXIS_QUESTIONS: dict[str, dict] = {
    "movement": {
        "type": "choice",
        "instructions": f"Which movement keys should be held for {HORIZON}?",
        "criteria": {
            "forward": "Walk forward",
            "backward": "Walk backward",
            "strafe_left": "Step sideways to the left",
            "strafe_right": "Step sideways to the right",
            "stop": "Release all movement keys",
        },
    },
    "horizontal_camera": {
        "type": "choice",
        "instructions": f"How should the view turn horizontally over {HORIZON}?",
        "criteria": {
            "hard_left": "Turn the view sharply left",
            "slight_left": "Turn the view slightly left",
            "maintain": "Keep the current heading",
            "slight_right": "Turn the view slightly right",
            "hard_right": "Turn the view sharply right",
        },
    },
    "vertical_camera": {
        "type": "choice",
        "instructions": f"How should the view tilt vertically over {HORIZON}?",
        "criteria": {
            "up": "Tilt the view up",
            "maintain": "Keep the current pitch",
            "down": "Tilt the view down",
        },
    },
    "jump": {
        "type": "choice",
        "instructions": f"Should the player jump during {HORIZON}?",
        "criteria": {"yes": "Jump", "no": "Do not jump"},
    },
    "interact": {
        "type": "choice",
        "instructions": f"Which mouse action should be used during {HORIZON}?",
        "criteria": {
            "attack": "Left click: attack or break the targeted block or mob",
            "use": "Right click: use, place or open the targeted thing",
            "neither": "No mouse click",
        },
    },
    "menu": {
        "type": "choice",
        "instructions": "Is a menu screen open that should be closed now?",
        "criteria": {
            "close_menu": "Close the open inventory, crafting or other menu screen",
            "no_menu_action": "No menu needs closing",
        },
    },
}


def multi_axis_to_bundled(choices: dict[str, str]) -> str:
    """Collapse multi-axis choices onto one BUNDLED_ACTIONS key for scoring."""
    if choices.get("menu") == "close_menu":
        return "close_menu"
    movement = choices["movement"]
    if movement != "forward":
        return movement
    if choices.get("jump") == "yes":
        return "jump_forward"
    camera = choices.get("horizontal_camera", "maintain")
    if camera.endswith("left"):
        return "forward_left"
    if camera.endswith("right"):
        return "forward_right"
    return "forward"


def multi_axis_contradictions(choices: dict[str, str]) -> list[str]:
    """Combinations a controller could not execute sensibly together."""
    found = []
    if choices.get("menu") == "close_menu" and (
        choices["movement"] != "stop" or choices.get("jump") == "yes"
    ):
        found.append("close_menu while also moving or jumping")
    if choices["movement"] == "stop" and choices.get("jump") == "yes":
        found.append("stop while jumping")
    if choices["movement"] == "backward" and choices.get("jump") == "yes":
        found.append("backward while jumping")
    return found
