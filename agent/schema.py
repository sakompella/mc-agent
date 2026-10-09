"""The fixed perception questions, asked of every frame, and their typed answers."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class Ahead(StrEnum):
    OPEN = "open"
    STEP = "step"
    WALL = "wall"
    HAZARD = "hazard"


class Hazard(StrEnum):
    NONE = "none"
    LAVA = "lava"
    WATER = "water"
    DROP = "drop"


class Side(StrEnum):
    LEFT = "left"
    AHEAD = "ahead"
    RIGHT = "right"


NONE = "none"
NOT_VISIBLE = "not_visible"


@dataclass(frozen=True)
class Question:
    id: str
    text: str
    choices: dict[str, str]  # choice id -> description

    def as_eval_question(self) -> dict:
        return {
            "id": self.id,
            "text": self.text,
            "choices": [{"id": k, "description": v} for k, v in self.choices.items()],
        }


QUESTIONS = (
    Question(
        "menu",
        "Is an inventory, crafting or other menu screen open over the game view?",
        {
            "yes": "A menu or screen covers the game view",
            "no": "The game view is clear",
        },
    ),
    Question(
        "ahead",
        "What is directly ahead of the player, within about three blocks?",
        {
            Ahead.OPEN: "Open, walkable ground",
            Ahead.STEP: "A single one-block step that can be jumped",
            Ahead.WALL: "A tall wall or obstacle that cannot be jumped",
            Ahead.HAZARD: "Lava, water or a drop-off",
        },
    ),
    Question(
        "hazard",
        "Which hazard would the player walk into within about three blocks by going straight ahead?",
        {
            Hazard.NONE: "None, the straight path is solid ground",
            Hazard.LAVA: "Lava",
            Hazard.WATER: "Water",
            Hazard.DROP: "A deep pit or cliff edge",
        },
    ),
    Question(
        "hostile",
        "Is a hostile mob visible, and on which side?",
        {
            NONE: "No hostile mob is visible",
            Side.LEFT: "A hostile mob on the left side of the view",
            Side.AHEAD: "A hostile mob near the centre of the view",
            Side.RIGHT: "A hostile mob on the right side of the view",
        },
    ),
    Question(
        "arrived",
        "Is the target block directly ahead of the player and within about 2 blocks?",
        {
            "yes": "The target is right in front, within 2 blocks",
            "no": "The target is farther, off to a side, or not visible",
        },
    ),
    Question(
        "target",
        "Where is the target named in the objective?",
        {
            Side.LEFT: "On the left side of the view",
            Side.AHEAD: "Near the centre of the view",
            Side.RIGHT: "On the right side of the view",
            NOT_VISIBLE: "Not visible",
        },
    ),
)


def eval_case(objective: str) -> dict:
    """The request shape `eval.adapters` expects. Carries no scene information."""
    return {"objective": objective, "questions": [q.as_eval_question() for q in QUESTIONS]}


@dataclass(frozen=True)
class Perception:
    menu_open: bool
    arrived: bool
    ahead: Ahead
    hazard: Hazard
    hostile: Side | None
    target: Side | None

    @property
    def danger_ahead(self) -> bool:
        """Either answer alone is enough, so a contradictory pair still counts as danger."""
        return self.ahead in (Ahead.WALL, Ahead.HAZARD) or self.hazard is not Hazard.NONE

    @staticmethod
    def from_answers(answers: dict) -> Perception:
        """`answers` is the normalized backend output: question id -> {"choice": id, ...}."""
        pick = {q.id: answers[q.id]["choice"] for q in QUESTIONS}
        return Perception(
            menu_open=pick["menu"] == "yes",
            arrived=pick["arrived"] == "yes",
            ahead=Ahead(pick["ahead"]),
            hazard=Hazard(pick["hazard"]),
            hostile=None if pick["hostile"] == NONE else Side(pick["hostile"]),
            target=None if pick["target"] == NOT_VISIBLE else Side(pick["target"]),
        )
