import re


def answer_respawn_query(stored: str, command: str) -> str:
    """What the server answers `data get entity <player> respawn[.field]` when `stored` is the player's whole `respawn` compound (or a reply that is
    not data, such as "No entity was found", which every query then gets). Like the server, it never gives the fields of the compound at once."""
    data = f"{command.split()[3]} has the following entity data: "
    if not stored.startswith(data + "{"):
        return stored or f"Found no elements matching {command.rpartition(' ')[2]}"
    path = command.rpartition(" ")[2]
    if path == "respawn":
        return stored[: len(data) + 60] + "..."
    field = path.removeprefix("respawn.")
    found = re.search(rf"[{{ ]{field}: (\[I; [^\]]*\]|[^,}}]*)", stored)
    return f"{data}{found.group(1)}" if found else f"Found no elements matching {path}"


def answer_world_copy(command: str) -> str:
    """What the server answers a `clone` or `fill` that worked, and "" for any other command."""
    return {"clone": "Successfully cloned 1 blocks", "fill": "Successfully filled 1 blocks"}.get(command.split()[0], "")
