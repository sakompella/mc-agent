"""The topics of the synthetic pack (`synthetic.py`), each a tuple of scene builders that take a seeded generator."""

from scenes import aim, chat, crafting, failures, pillar, sight

TOPICS = {
    module.TOPIC: module.SCENES
    for module in (sight, crafting, pillar, aim, failures, chat)
}
