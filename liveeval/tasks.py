"""What the early-game tasks are: the milestones of the chain and the two tasks that end at one of them. The runner is `liveeval/early_game.py`."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Milestone:
    """An item of the chain. `item` is an item id or a `#tag`, as `clear` takes it. `advancement` is one the same item grants, which stays true after the item is used up."""

    name: str
    item: str
    advancement: str | None = None


LOG = Milestone("log", "#minecraft:logs")
PLANKS = Milestone("planks", "#minecraft:planks")
CRAFTING_TABLE = Milestone("crafting_table", "minecraft:crafting_table", "minecraft:story/root")
WOODEN_PICKAXE = Milestone("wooden_pickaxe", "minecraft:wooden_pickaxe")
COBBLESTONE = Milestone("cobblestone", "minecraft:cobblestone", "minecraft:story/mine_stone")
STONE_PICKAXE = Milestone("stone_pickaxe", "minecraft:stone_pickaxe", "minecraft:story/upgrade_tools")
MILESTONES = (LOG, PLANKS, CRAFTING_TABLE, WOODEN_PICKAXE, COBBLESTONE, STONE_PICKAXE)


@dataclass(frozen=True)
class Task:
    name: str
    objective: str
    goal: Milestone
    seconds: int  # the default time cap


TASKS = {
    "table": Task("table", "Make a crafting table.", CRAFTING_TABLE, 600),
    "pickaxe": Task("pickaxe", "Make a stone pickaxe.", STONE_PICKAXE, 1800),
}
