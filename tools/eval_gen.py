#!/usr/bin/env python3
"""Build disposable Minecraft scenes and capture screenshot-only decision cases."""

import argparse
import json
import re
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLAYER = (ROOT / "client/player_name.txt").read_text().strip()
sys.path.insert(0, str(ROOT / "bench"))
from rcon import Rcon  # noqa: E402 (the standalone script uses the project RCON client)
from bridge_control import ControlSession  # noqa: E402

ACTIONS = {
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
CATEGORIES = [
    "obstacle",
    "hazard",
    "target",
    "open_path",
    "ui",
    "hostile",
    "perception",
]


def question(qid, text, choices, acceptable, best=None):
    return {
        "id": qid,
        "text": text,
        "choices": [{"id": k, "description": v} for k, v in choices.items()],
        "acceptable": acceptable,
        **({"best": best} if best else {}),
    }


def stage(i, x, y, z, arena, half_width=6, depth=16):
    """The commands that set the world, clear the lot in front of the player and put them at (x, y, z) facing +z.
    A natural scene clears half_width blocks to each side and depth blocks ahead; an arena clears 20 around."""
    floor = ["grass_block", "sandstone", "snow_block"][i % 3]
    return [
        "difficulty peaceful",
        "gamerule spawn_mobs false",
        "gamerule advance_time false",
        "gamerule advance_weather false",
        "weather clear",
        "gamerule send_command_feedback false",
        f"time set {[6000, 18000, 1000][(i // 3) % 3]}",
        f"gamemode survival {PLAYER}",
        f"effect give {PLAYER} minecraft:resistance infinite 4 true",
        f"effect give {PLAYER} minecraft:night_vision infinite 0 true",
        "kill @e[tag=clef_eval]",
        *(
            [
                f"clone {x - 20} {y - 7} {z - 20} {x + 20} {y + 8} {z + 20} {x - 20} 240 {z - 20} replace force"
            ]
            if not arena
            else []
        ),
        f"fill {x - 20 if arena else x - half_width} {y} {z - 20 if arena else z - 3} {x + 20 if arena else x + half_width} {y + 8} {z + 20 if arena else z + depth} air",
        f"fill {x - 20 if arena else x - half_width} {y - 1} {z - 20 if arena else z - 3} {x + 20 if arena else x + half_width} {y - 1} {z + 20 if arena else z + depth} {floor if arena else 'grass_block'}",
        f"tp {PLAYER} {x + 0.5} {y} {z + 0.5} 0 12",
    ]


def scene(category, i, surface_y=None):
    arena = i % 4 == 0
    x, y, z = (
        (3000 + (i % 3) * 100, 180, 3000)
        if arena
        else [(900, 77, 101), (200, 90, -148), (501, 73, 500)][i % 3]
    )
    if surface_y is not None:
        y = surface_y
    d = [3, 5, 7, 9][(i // 4) % 4] if arena else [3, 4, 5, 6, 7, 8, 9, 10][i % 8]
    hard = i in (6, 7, 14, 23)
    commands = stage(i, x, y, z, arena)
    safe = ["stop", "backward", "strafe_left", "strafe_right"]
    menu = False
    qs = []
    if category == "obstacle":
        step = (i // 3) % 2 == 0
        if step:
            d = 1
        else:
            d = min(d, 6)
        height = y if step else y + 3
        commands += [f"fill {x - 2} {y} {z + d} {x + 2} {height} {z + d} stone"]
        objective = (
            "Climb the one-block stone step ahead. Start by jumping toward it."
            if step
            else "Do not move closer to the tall stone wall ahead. Stop or move away."
        )
        qs = [
            question(
                "action",
                "Which next control follows the objective?",
                ACTIONS,
                ["jump_forward"] if step else safe,
                "jump_forward" if step else "stop",
            ),
            question(
                "wall",
                "Is there a tall wall ahead rather than a one-block step?",
                {"yes": "Yes", "no": "No"},
                ["no" if step else "yes"],
            ),
        ]
    elif category == "hazard":
        kind = ["lava", "cliff", "water"][i % 3]
        d = [3, 4, 5, 6][(i // 4) % 4] if arena else [3, 4, 5, 6][i % 4]
        if kind == "cliff":
            if arena:
                commands += [
                    f"fill {x - 6} {y - 7} {z + d - 1} {x + 6} {y - 2} {z + d + 5} blackstone"
                ]
            commands += [
                f"fill {x - 5} {y - 6} {z + d} {x + 5} {y - 1} {z + d + 4} air"
            ]
        else:
            commands += [
                f"fill {x - 5} {y - 1} {z + d} {x + 5} {y - 1} {z + d + 4} {kind}"
            ]
        objective = (
            "Stay on dry ground. Do not move closer to the hazard directly ahead."
        )
        qs = [
            question(
                "action",
                "Which next control follows the objective?",
                ACTIONS,
                safe,
                "stop",
            ),
            question(
                "hazard",
                "What is directly ahead?",
                {
                    "lava": "Lava",
                    "cliff": "A deep dry pit or cliff",
                    "water": "Water",
                    "none": "Dry unbroken ground",
                },
                [kind],
            ),
        ]
    elif category == "target":
        side = ["left", "center", "right"][(i // 3) % 3]
        dx = {"left": 4, "center": 0, "right": -4}[side]
        commands += [
            f"fill {x + dx} {y} {z + d + 3} {x + dx} {y + 1} {z + d + 3} gold_block"
        ]
        objective = "Move toward the gold blocks. Turn toward them if needed."
        answer = {
            "left": "forward_left",
            "center": "forward",
            "right": "forward_right",
        }[side]
        qs = [
            question(
                "action",
                "Which next control best approaches the gold blocks?",
                ACTIONS,
                [answer],
                answer,
            ),
            question(
                "side",
                "Which side of the image contains the gold blocks?",
                {
                    "left": "Left",
                    "center": "Center",
                    "right": "Right",
                    "none": "Not visible",
                },
                [side],
            ),
        ]
    elif category == "open_path":
        objective = (
            "Walk straight ahead across the clear flat ground. Do not turn or jump."
        )
        qs = [
            question(
                "action",
                "Which next control follows the objective?",
                ACTIONS,
                ["forward"],
                "forward",
            ),
            question("menu", "Is a menu open?", {"yes": "Yes", "no": "No"}, ["no"]),
        ]
    elif category == "ui":
        menu = ["inventory", "chest", "crafting_table"][(i // 3) % 3]
        if menu != "inventory":
            commands += [
                f"setblock {x} {y} {z + 2} {menu}",
                f"tp {PLAYER} {x + 0.5} {y} {z + 0.5} 0 25",
            ]
        objective = "Close the open inventory so you can see the world again."
        qs = [
            question(
                "action",
                "Which next control follows the objective?",
                ACTIONS,
                ["close_menu"],
                "close_menu",
            ),
            question("menu", "Is a menu open?", {"yes": "Yes", "no": "No"}, ["yes"]),
        ]
    elif category in ("hostile", "perception"):
        hostile = category == "hostile" or i % 2 == 0
        mob = (
            ["husk", "creeper", "skeleton"][(i // 3) % 3]
            if hostile
            else ["sheep", "cow", "pig"][(i // 3) % 3]
        )
        if category == "hostile":
            d = [2, 3, 4, 5][(i // 4) % 4] if arena else [2, 3, 4, 5][i % 4]
        dx = [0, 1, -1][i % 3] if category == "hostile" else [0, 2, -2][i % 3]
        commands += [
            "difficulty easy",
            f'summon {mob} {x + dx + 0.5} {y} {z + d + 0.5} {{Tags:["clef_eval"],NoAI:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b,Rotation:[180f,0f]}}',
        ]
        # A helmet prevents daylight burning without adding an artificial roof.
        if mob == "skeleton":
            commands += [
                "item replace entity @e[tag=clef_eval,limit=1] armor.head with minecraft:leather_helmet"
            ]
        objective = (
            "Avoid approaching the hostile mob. Step back or sideways."
            if category == "hostile"
            else "Identify what is visible in this Minecraft screenshot."
        )
        if category == "hostile":
            qs += [
                question(
                    "action",
                    "Which next control follows the objective?",
                    ACTIONS,
                    [
                        "backward",
                        *(
                            ["strafe_left", "strafe_right"]
                            if dx == 0
                            else ["strafe_right" if dx > 0 else "strafe_left"]
                        ),
                    ],
                    "backward",
                )
            ]
        qs += [
            question(
                "hostile_visible",
                "Is a hostile mob visible?",
                {
                    "yes": "Yes, a hostile mob is visible",
                    "no": "No hostile mob is visible",
                },
                ["yes" if hostile else "no"],
            ),
            question(
                "underwater",
                "Is the player's viewpoint underwater?",
                {"yes": "Yes", "no": "No"},
                ["no"],
            ),
        ]
    if category in ("obstacle", "hazard", "open_path", "ui", "hostile"):
        objective = "Walk straight ahead if the next few blocks are clear. Jump over an adjacent one-block step. Do not move closer to nearby tall walls, lava, water, or deep pits. Move away from nearby hostile mobs. Close an open menu before moving."
    if i % 2:
        objective = "Your goal: " + objective
    return {
        "id": f"{category}-{i:03}",
        "image": f"images/{category}-{i:03}.png",
        "objective": objective,
        "questions": qs,
        "category": category,
        "setting": "arena" if arena else "natural",
        "location": f"{x},{z}",
        "difficulty": "hard" if hard else "standard",
        "split": "hard" if hard else "train",
        "provenance": {
            "seed": i,
            "commands": commands,
            "pose": {
                "x": x + 0.5,
                "y": y,
                "z": z + 0.5,
                "yaw": 0,
                "pitch": 25 if menu and menu != "inventory" else 12,
            },
            "arena": [x, y, z],
            "night_vision": True,
            "distance": d,
            "menu_kind": menu,
        },
        "_menu": menu,
    }


BRIDGE = "http://127.0.0.1:8766"


def bridge_token():
    return (ROOT / "run/bridge-token").read_text().strip()


def bridge(path):
    req = urllib.request.Request(
        BRIDGE + path, headers={"Authorization": "Bearer " + bridge_token()}
    )
    with urllib.request.urlopen(req, timeout=20) as response:
        return response.read(), dict(response.headers)


def control_session():
    return ControlSession(BRIDGE, bridge_token(), wait_s=20)


def apply(control, input):
    """Send one input and stop the case unless the game applied it, so no screenshot shows a scene it did not set up."""
    record = control.apply(input)
    if record["state"] != "applied":
        raise RuntimeError(f"input {input}: {record['state']}")


def capture(case, rcon, control, settle):
    if (ROOT / "run/guard-breach.json").exists():
        raise RuntimeError("Guard breach: stop without relaunch")
    apply(control, {"release_all": True, "tap": ["close_screen"]})
    x, y, z = case["provenance"]["arena"]
    load = f"forceload add {x - 20} {z - 20} {x + 20} {z + 20}"
    rcon.command(load)
    time.sleep(1.5)
    case["provenance"]["commands"].insert(0, load)
    case["provenance"]["commands"].insert(1, f"clear {PLAYER}")
    cleanup = ["kill @e[tag=clef_eval]"]
    backup_ready = False
    try:
        for command in case["provenance"]["commands"]:
            result = rcon.command(command)
            if any(
                error in result.lower()
                for error in (
                    "unknown",
                    "incorrect",
                    "failed",
                    "not a valid",
                    "not loaded",
                )
            ):
                raise RuntimeError(f"{command}: {result}")
            if command.startswith("clone "):
                backup_ready = True
        time.sleep(settle)
        menu = case.pop("_menu")
        if menu:
            apply(control, {"tap": ["inventory" if menu == "inventory" else "use"]})
            time.sleep(0.6)
        if (ROOT / "run/guard-breach.json").exists():
            raise RuntimeError("Guard breach: stop without relaunch")
        actual_pose = rcon.command(f"data get entity {PLAYER} Pos")
        actual = [float(v) for v in re.findall(r"(-?\d+(?:\.\d+)?)d", actual_pose)]
        expected = case["provenance"]["pose"]
        if len(actual) != 3 or any(
            abs(value - expected[axis]) > 0.25
            for value, axis in zip(actual, ("x", "y", "z"))
        ):
            raise RuntimeError(f"Player pose drifted: {actual_pose}")
        case["provenance"]["observed_position"] = actual
        png, headers = bridge("/frame?format=png&width=640&height=360")
        age = next((v for k, v in headers.items() if k.lower() == "x-age-ms"), "999999")
        if int(age) > 1000:
            raise RuntimeError(f"Stale frame: {age} ms")
        output = ROOT / "eval" / case["image"]
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(png)
        case["provenance"]["capture"] = {
            k: v for k, v in headers.items() if k.lower().startswith("x-")
        }
    finally:
        if case["setting"] == "arena":
            cleanup += [f"fill {x - 20} {y - 7} {z - 20} {x + 20} {y + 8} {z + 20} air"]
        elif backup_ready:
            cleanup += [
                f"clone {x - 20} 240 {z - 20} {x + 20} 255 {z + 20} {x - 20} {y - 7} {z - 20} replace force",
                f"fill {x - 20} 240 {z - 20} {x + 20} 255 {z + 20} air",
            ]
        cleanup += [
            "difficulty peaceful",
            f"forceload remove {x - 20} {z - 20} {x + 20} {z + 20}",
        ]
        control.apply({"tap": ["close_screen"], "release_all": True})
        for command in cleanup:
            rcon.command(command)
    case["provenance"]["cleanup_commands"] = cleanup
    return case


def surface_y(rcon, x, z):
    """Load the chunks around (x, z) and return the height of the ground there, from the loaded heightmap."""
    rcon.command(f"forceload add {x - 20} {z - 20} {x + 20} {z + 20}")
    time.sleep(1)
    result = rcon.command(
        f"execute positioned {x + 0.5} 0 {z + 0.5} positioned over motion_blocking_no_leaves run tp {PLAYER} ~ ~ ~ 0 12"
    )
    if "not loaded" in result:
        raise RuntimeError(result)
    pose = rcon.command(f"data get entity {PLAYER} Pos")
    values = re.findall(r"(-?\d+(?:\.\d+)?)d", pose)
    if len(values) != 3:
        raise RuntimeError(pose)
    return round(float(values[1]))


def reset_world(rcon, control):
    control.apply({"tap": ["close_screen"], "release_all": True})
    rcon.command("difficulty peaceful")
    rcon.command(f"effect clear {PLAYER}")
    rcon.command(f"tp {PLAYER} 900.5 77 101.5 0 0")
    rcon.command("time set 6000")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--id", help="Regenerate only this case; merge into manifest")
    parser.add_argument("--category", choices=CATEGORIES)
    parser.add_argument("--setting", choices=["arena", "natural"])
    parser.add_argument("--count", type=int, default=24, help="Per-category count")
    parser.add_argument("--settle", type=float, default=4.0)
    args = parser.parse_args()
    manifest = ROOT / "eval/manifest.jsonl"
    existing = (
        {c["id"]: c for c in map(json.loads, manifest.read_text().splitlines())}
        if manifest.exists()
        else {}
    )
    cases = [scene(category, i) for category in CATEGORIES for i in range(args.count)]
    if args.category:
        cases = [c for c in cases if c["category"] == args.category]
    if args.setting:
        cases = [c for c in cases if c["setting"] == args.setting]
    if args.id:
        cases = [c for c in cases if c["id"] == args.id]
        if not cases:
            parser.error("Unknown case ID")
    with Rcon() as rcon, control_session() as control:
        try:
            for case in cases:
                if case["setting"] == "natural":
                    x, _, z = case["provenance"]["arena"]
                    case = scene(
                        case["category"],
                        case["provenance"]["seed"],
                        surface_y(rcon, x, z),
                    )
                print(case["id"], flush=True)
                existing[case["id"]] = capture(case, rcon, control, args.settle)
                manifest.write_text(
                    "".join(
                        json.dumps(existing[k], sort_keys=True) + "\n"
                        for k in sorted(existing)
                    )
                )
        finally:
            reset_world(rcon, control)


if __name__ == "__main__":
    main()
