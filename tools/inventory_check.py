#!/usr/bin/env python3
"""Scripted inventory/container/crafting live check. No model calls.

Run from the shared checkout after installing the slot-click bridge mod:
    python tools/inventory_check.py
    python tools/inventory_check.py --restore
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from liveeval import run  # noqa: E402

RECORD = run.INVENTORY_RECORD
# All fixture edits are inside the evaluator's saved arena.
CHEST = "900 77 104"
BARRELS = ("894 77 100", "894 77 101")
PLAYER_SLOTS = (
    *(f"hotbar.{i}" for i in range(9)),
    *(f"inventory.{i}" for i in range(27)),
    "armor.feet",
    "armor.legs",
    "armor.chest",
    "armor.head",
    "weapon.offhand",
)
GAME_MODES = ("survival", "creative", "adventure", "spectator")
WAIT_S = 5.0


class CheckFailed(Exception):
    pass


def write_json(path: Path, value: object) -> None:
    run.write_atomic(path, json.dumps(value, indent=2) + "\n")


def append_json(path: Path, value: object) -> None:
    with path.open("a") as out:
        out.write(json.dumps(value) + "\n")


def slot_items(screen: dict) -> dict[int, dict]:
    """Require explicit empty slots, so an absent slot cannot pass as empty."""
    slots = screen.get("slots", [])
    indexed = {slot["index"]: slot for slot in slots}
    if len(indexed) != len(slots):
        raise CheckFailed("duplicate menu slot index")
    return indexed


def matches(screen: dict, expected: dict[int, tuple[str | None, int]]) -> bool:
    slots = slot_items(screen)
    return all(
        index in slots
        and slots[index].get("count") == count
        and (slots[index].get("name") == name if count else "name" not in slots[index])
        for index, (name, count) in expected.items()
    )


class Bridge:
    def __init__(self, url: str, token: str, out: Path):
        self.url, self.token, self.out = url.rstrip("/"), token, out
        self.frame_number = 0

    def request(self, path: str, body: dict | None = None):
        headers = {"Authorization": f"Bearer {self.token}"}
        data = None if body is None else json.dumps(body).encode()
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(self.url + path, data=data, headers=headers)
        with urllib.request.urlopen(request, timeout=WAIT_S) as response:
            return response.read(), response.headers

    def get(self, path: str) -> dict:
        data, _ = self.request(path)
        return json.loads(data)

    def frame(self, label: str) -> int:
        requested_ms = time.time() * 1000
        deadline = time.monotonic() + WAIT_S
        while True:
            data, headers = self.request(
                "/frame?format=png&width=640&height=360&level=1"
            )
            if float(headers["X-Captured-At-Ms"]) >= requested_ms:
                break
            if time.monotonic() >= deadline:
                raise CheckFailed("fresh frame timed out")
            time.sleep(0.05)
        self.frame_number += 1
        name = f"{self.frame_number:03d}-{label}"
        (self.out / "frames" / f"{name}.png").write_bytes(data)
        write_json(self.out / "frames" / f"{name}.json", dict(headers))
        return int(headers["X-Screen-Id"])

    def input(self, body: dict, *, refused: bool = False) -> None:
        # Never retry an uncertain input, especially a click.
        entry = {"at": time.time(), "input": body, "expect_refused": refused}
        append_json(self.out / "actions.jsonl", entry)
        data, _ = self.request("/input", body)
        seq = json.loads(data)["seq"]
        deadline = time.monotonic() + WAIT_S
        while time.monotonic() < deadline:
            state = self.get("/input")
            if state["applied_seq"] >= seq:
                actual = seq in state.get("refused_seqs", [])
                append_json(self.out / "actions.jsonl", {"seq": seq, "state": state})
                if actual != refused:
                    raise CheckFailed(
                        f"input {seq}: refused={actual}, expected {refused}"
                    )
                return
            time.sleep(0.05)
        raise CheckFailed(f"input {seq} acknowledgement timed out; not retried")

    def click(
        self,
        slot: int,
        label: str,
        *,
        button: str = "left",
        shift: bool = False,
        screen: int | None = None,
        refused: bool = False,
    ) -> None:
        identity = self.frame(label) if screen is None else screen
        self.input(
            {
                "click": {
                    "slot": slot,
                    "button": button,
                    "shift": shift,
                    "screen": identity,
                }
            },
            refused=refused,
        )

    def wait_screen(self, kind: str, label: str, expected: dict | None = None) -> dict:
        deadline = time.monotonic() + WAIT_S
        last = {}
        while time.monotonic() < deadline:
            last = self.get("/screen")
            if last.get("screen") == kind and (
                expected is None or matches(last, expected)
            ):
                write_json(self.out / f"{label}.screen.json", last)
                self.frame(label)
                append_json(
                    self.out / "checks.jsonl",
                    {"check": label, "passed": True, "screen": last},
                )
                return last
            time.sleep(0.1)
        append_json(
            self.out / "checks.jsonl",
            {"check": label, "passed": False, "screen": last, "expected": expected},
        )
        self.frame(label + "-failed")
        raise CheckFailed(f"{label}: expected {kind} with {expected}, got {last}")


class LoggedRcon:
    def __init__(self, rcon, out: Path):
        self.rcon, self.out = rcon, out

    def command(self, command: str) -> str:
        reply = self.rcon.command(command)
        append_json(
            self.out / "fixture.jsonl",
            {"at": time.time(), "command": command, "reply": reply},
        )
        # save_world/restore_world must not discard their recovery record on a failed clone.
        if command.startswith("clone ") and "Successfully cloned" not in reply:
            raise CheckFailed(f"arena clone failed: {reply}")
        if command.startswith("fill ") and not any(
            text in reply for text in ("Successfully filled", "No blocks were filled")
        ):
            raise CheckFailed(f"arena fill failed: {reply}")
        return reply

    def require(self, command: str, marker: str) -> str:
        reply = self.command(command)
        if marker not in reply:
            raise CheckFailed(f"fixture command failed: {command}: {reply}")
        return reply


def entity_value(rcon: LoggedRcon, path: str) -> str:
    reply = rcon.command(f"data get entity {run.PLAYER} {path}")
    if run.DATA not in reply:
        raise CheckFailed(f"cannot save player {path}: {reply}")
    return reply.partition(run.DATA)[2].strip()


def require_clean_fixture() -> None:
    if any(path.exists() for path in (RECORD, run.CHANGES, run.RESPAWN_RECORD)):
        raise CheckFailed(
            "unrestored fixture exists; restore it before starting another check"
        )


def set_game_mode(rcon: LoggedRcon, mode: int) -> None:
    rcon.command(f"gamemode {GAME_MODES[mode]} {run.PLAYER}")
    actual = int(entity_value(rcon, "playerGameType"))
    if actual != mode:
        raise CheckFailed(f"game mode is {actual}, expected {mode}")


def save_fixture(rcon: LoggedRcon, out: Path) -> dict:
    require_clean_fixture()
    position = entity_value(rcon, "Pos")
    rotation = entity_value(rcon, "Rotation")
    dimension = json.loads(entity_value(rcon, "Dimension"))
    if not re.fullmatch(r"[a-z0-9_.-]+:[a-z0-9_./-]+", dimension):
        raise CheckFailed("invalid saved dimension")
    pose = [
        float(n)
        for value in (position, rotation)
        for n in re.findall(run.NUMBER, value)
    ]
    if len(pose) != 5:
        raise CheckFailed("cannot parse saved player pose")
    mode = int(entity_value(rcon, "playerGameType"))
    selected = int(entity_value(rcon, "SelectedItemSlot"))
    if mode not in range(4) or selected not in range(9):
        raise CheckFailed("cannot parse saved game mode or selected hotbar slot")
    occupied: list[int] = []
    record = {
        "out": str(out.resolve()),
        "pose": pose,
        "dimension": dimension,
        "mode": mode,
        "selected": selected,
        "inventory_ready": False,
        "occupied": occupied,
        "world_ready": False,
    }
    write_json(RECORD, record)
    run.save_world(rcon, inventory_check=True)
    record["world_ready"] = True
    write_json(RECORD, record)
    for barrel in BARRELS:
        rcon.command(f"fill {barrel} {barrel} minecraft:air")
        rcon.require(f"setblock {barrel} minecraft:barrel", "Changed the block")
    for index, slot in enumerate(PLAYER_SLOTS):
        reply = rcon.command(f"execute if items entity {run.PLAYER} {slot} *")
        if "Test failed" in reply:
            continue
        if "Test passed" not in reply:
            raise CheckFailed(f"cannot inspect inventory slot {slot}: {reply}")
        barrel, container = BARRELS[index // 27], index % 27
        rcon.require(
            f"item replace block {barrel} container.{container} from entity {run.PLAYER} {slot}",
            "Replaced",
        )
        occupied.append(index)
    record["inventory_ready"] = True
    write_json(RECORD, record)
    write_json(out / "saved-player.json", record)
    rcon.command(f"clear {run.PLAYER}")
    set_game_mode(rcon, 0)
    rcon.command("fill 897 76 99 903 76 106 minecraft:stone")
    rcon.command("fill 897 77 99 903 80 106 minecraft:air")
    rcon.require(f"setblock {CHEST} minecraft:chest[facing=north]", "Changed the block")
    rcon.require(
        f"item replace entity {run.PLAYER} hotbar.0 with minecraft:oak_log 1",
        "Replaced",
    )
    rcon.require(
        f"item replace entity {run.PLAYER} hotbar.1 with minecraft:cobblestone 8",
        "Replaced",
    )
    rcon.require(
        f"execute in minecraft:overworld run tp {run.PLAYER} 900.5 77 101.5 0 20.5",
        "Teleported",
    )
    return record


def restore_fixture(rcon: LoggedRcon, bridge: Bridge) -> None:
    if not RECORD.exists():
        return
    record = json.loads(RECORD.read_text())
    bridge.input({"release_all": True, "tap": ["close_screen"]})
    bridge.wait_screen("world", "cleanup-world")
    if record["inventory_ready"]:
        rcon.command(f"clear {run.PLAYER}")
        for index in record["occupied"]:
            barrel, container = BARRELS[index // 27], index % 27
            rcon.require(
                f"item replace entity {run.PLAYER} {PLAYER_SLOTS[index]} from block {barrel} container.{container}",
                "Replaced",
            )
        # Mark only after every copy, so an interrupted restore can safely repeat.
        record["inventory_ready"] = False
        write_json(RECORD, record)
    set_game_mode(rcon, 0)
    bridge.input({"tap": [f"hotbar_{record['selected'] + 1}"]})
    deadline = time.monotonic() + WAIT_S
    while int(entity_value(rcon, "SelectedItemSlot")) != record["selected"]:
        if time.monotonic() >= deadline:
            raise CheckFailed("saved hotbar selection was not restored")
        time.sleep(0.05)
    set_game_mode(rcon, record["mode"])
    if int(entity_value(rcon, "SelectedItemSlot")) != record["selected"]:
        raise CheckFailed("restoring game mode changed the saved hotbar selection")
    # Expand the float's round-tripping decimal without exponent notation for tp.
    pose = " ".join(format(Decimal(str(n)), "f") for n in record["pose"])
    rcon.require(
        f"execute in {record['dimension']} run tp {run.PLAYER} {pose}", "Teleported"
    )
    if record["world_ready"] or run.CHANGES.exists():
        run.restore_world(rcon, inventory_check=True)
    RECORD.unlink()


def exercise(bridge: Bridge) -> None:
    bridge.input({"tap": ["inventory"]})
    bridge.wait_screen(
        "inventory",
        "fixture-inventory",
        {36: ("Oak Log", 1), 37: ("Cobblestone", 8), 9: (None, 0)},
    )
    old_screen = bridge.frame("before-reopen")
    bridge.input({"tap": ["close_screen"]})
    bridge.wait_screen("world", "closed-inventory")
    bridge.input({"tap": ["inventory"]})
    bridge.wait_screen("inventory", "reopened-inventory")
    bridge.click(36, "stale-screen", screen=old_screen, refused=True)
    bridge.wait_screen(
        "inventory", "stale-click-unchanged", {36: ("Oak Log", 1), 9: (None, 0)}
    )
    bridge.click(999, "invalid-slot", refused=True)
    bridge.wait_screen("inventory", "invalid-click-unchanged", {36: ("Oak Log", 1)})
    bridge.click(36, "pick-log")
    bridge.click(9, "place-log-main")
    bridge.wait_screen(
        "inventory", "hotbar-to-main", {36: (None, 0), 9: ("Oak Log", 1)}
    )
    # Right click splits eight into two stacks of four, then shift rejoins them.
    bridge.click(37, "split-stone", button="right")
    bridge.click(10, "place-half")
    bridge.wait_screen(
        "inventory", "right-split", {37: ("Cobblestone", 4), 10: ("Cobblestone", 4)}
    )
    bridge.click(10, "quick-move-half", shift=True)
    bridge.wait_screen(
        "inventory", "shift-merge", {37: ("Cobblestone", 8), 10: (None, 0)}
    )
    bridge.input({"tap": ["close_screen"]})
    bridge.wait_screen("world", "before-chest")
    bridge.input({"tap": ["use"]})
    bridge.wait_screen("container", "chest-open", {0: (None, 0), 27: ("Oak Log", 1)})
    bridge.click(27, "pick-log-main")
    bridge.click(0, "place-log-chest")
    bridge.wait_screen("container", "main-to-chest", {0: ("Oak Log", 1), 27: (None, 0)})
    bridge.click(0, "pick-log-chest")
    bridge.click(54, "place-log-hotbar")
    bridge.wait_screen(
        "container", "chest-to-hotbar", {0: (None, 0), 54: ("Oak Log", 1)}
    )
    bridge.input({"tap": ["close_screen"]})
    bridge.wait_screen("world", "before-crafting")
    bridge.input({"tap": ["inventory"]})
    bridge.wait_screen("inventory", "crafting-open", {36: ("Oak Log", 1), 1: (None, 0)})
    bridge.click(36, "pick-crafting-log")
    bridge.click(1, "place-crafting-log")
    bridge.wait_screen(
        "inventory", "recipe-preview", {1: ("Oak Log", 1), 0: ("Oak Planks", 4)}
    )
    bridge.click(0, "take-planks")
    bridge.click(36, "place-planks")
    bridge.wait_screen(
        "inventory",
        "crafted-four-planks",
        {0: (None, 0), 1: (None, 0), 36: ("Oak Planks", 4)},
    )
    bridge.input({"tap": ["close_screen"]})
    bridge.wait_screen("world", "finished")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        "--run-dir",
        type=Path,
        help="new run directory, default logs/runs/<timestamp>-inventory",
    )
    parser.add_argument("--bridge", default="http://127.0.0.1:8766")
    parser.add_argument("--token-file", type=Path, default=ROOT / "run/bridge-token")
    parser.add_argument(
        "--restore",
        action="store_true",
        help="recover a fixture left by an interrupted check",
    )
    args = parser.parse_args()
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    out = args.out or ROOT / "logs/runs" / f"{stamp}-inventory"
    out.mkdir(parents=True, exist_ok=False)
    (out / "frames").mkdir()
    summary = {
        "passed": False,
        "cleanup": False,
        "model_calls": 0,
        "started": time.time(),
    }
    try:
        bridge = Bridge(args.bridge, args.token_file.read_text().strip(), out)
        with run.arena_lock(), run.Rcon() as raw:
            rcon = LoggedRcon(raw, out)
            if args.restore:
                if not RECORD.exists() and run.CHANGES.exists():
                    raise CheckFailed(
                        "arena record is not this check's; use python -m liveeval restore"
                    )
                restore_fixture(rcon, bridge)
            else:
                bridge.wait_screen("world", "preflight")
                # Do not adopt another run's recovery record on preflight failure.
                require_clean_fixture()
                try:
                    save_fixture(rcon, out)
                    exercise(bridge)
                    item = entity_value(rcon, "Inventory[{Slot:0b}].id")
                    count = entity_value(rcon, "Inventory[{Slot:0b}].count")
                    passed = json.loads(item) == "minecraft:oak_planks" and count == "4"
                    append_json(
                        out / "checks.jsonl",
                        {
                            "check": "server-crafted-four-planks",
                            "passed": passed,
                            "item": item,
                            "count": count,
                        },
                    )
                    if not passed:
                        raise CheckFailed(
                            "server did not confirm four crafted oak planks"
                        )
                except (Exception, KeyboardInterrupt) as error:
                    summary["check_error"] = str(error) or type(error).__name__
                    raise
                finally:
                    try:
                        restore_fixture(rcon, bridge)
                    except (Exception, KeyboardInterrupt) as error:
                        summary["cleanup_error"] = str(error) or type(error).__name__
                        raise
            summary["cleanup"] = True
            summary["passed"] = True
    except (Exception, KeyboardInterrupt) as error:
        summary["error"] = str(error) or type(error).__name__
        summary["recovery_record"] = str(RECORD) if RECORD.exists() else None
    summary["cleanup"] = not RECORD.exists() and not run.CHANGES.exists()
    summary["seconds"] = round(time.time() - summary["started"], 2)
    write_json(out / "summary.json", summary)
    print(f"{out}: {'PASS' if summary['passed'] else 'FAIL'}")
    if "error" in summary:
        print(summary["error"], file=sys.stderr)
    return 0 if summary["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
