"""Yaw and pitch: compass yaws, `look`'s relative turns against `aim`'s absolute angles, and wrapping."""

import math
import random

from scenes.common import COMPASS, Scene, Step, View, compass, fill, wrap, write_and_run

TOPIC = "aim-math"

ANCHORS = (
    (
        "mcsdk/README.md",
        "yaw from -180 up to but not including 180, 0 facing south, 90 west, -90 east and -180 north",
    ),
    ("mcsdk/README.md", "so 200 is -160 and 180 is -180"),
    ("mcsdk/README.md", "`look({ yaw, pitch })` makes a relative turn"),
    (
        "mcsdk/README.md",
        "`dx` east, `dy` up, `dz` south (so with `camera.yaw` 0, walking forward is `dz` > 0)",
    ),
    (
        "mcsdk/README.md",
        "`turn` is the relative turn for `look` that puts the crosshair on the place seen (positive yaw right, positive pitch down)",
    ),
)

YAWS = dict(zip(COMPASS, (0, 45, 90, 135, 180, -135, -90, -45)))
TARGETS = ("iron_ore", "coal_ore", "oak_log", "crafting_table", "chest", "furnace")

FACE = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const aimed = await bot.aim({ yaw: {{yaw}}, pitch: 0 });

if (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}: ${aimed.error.hint}`);
const walked = await bot.walk({ forward: 1, maxMs: {{maxMs}} });

if (walked.isErr()) throw new Error(`walk: ${walked.error.code}: ${walked.error.hint}`);
const after = await walked.value.after;

if (after.isErr()) throw new Error(`walk after: ${after.error.code}`);
const moved = after.value.moved;

console.log(`ended ${after.value.endedBy}; camera yaw ${after.value.state.camera?.yaw}; moved ${moved === undefined ? "unknown" : `dx ${moved.dx} dz ${moved.dz}`}`);
"""

TURN_TO = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const seen = await core.observe({ reads: ["around"] });

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
const place = seen.value.around?.blocks.find((block) => block.name === "{{name}}");
const camera = seen.value.camera;

if (place === undefined || camera === undefined) throw new Error("no {{name}} in sight, or no camera");
const yaw = camera.yaw + place.turn.yaw;
const pitch = Math.max(-90, Math.min(90, camera.pitch + place.turn.pitch));
const aimed = await bot.aim({ yaw, pitch });

if (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}: ${aimed.error.hint}`);
const check = await core.observe({ reads: ["crosshair"] });

if (check.isErr()) throw new Error(`observe: ${check.error.kind}`);
const cross = check.value.crosshair;

console.log(`camera was ${camera.yaw} ${camera.pitch}, turn ${place.turn.yaw} ${place.turn.pitch}; aimed yaw ${yaw.toFixed(1)} pitch ${pitch.toFixed(1)}; camera now ${check.value.camera?.yaw} ${check.value.camera?.pitch}; crosshair ${cross?.kind === "target" ? `${cross.name} ${cross.blocks ?? "far"}` : "nothing"}`);
"""

def face_compass(rng: random.Random) -> Scene:
    word = rng.choice(COMPASS)
    yaw = YAWS[word]
    blocks = rng.randint(5, 20)
    budget = round(blocks / 4.3 * 1000)
    rad = math.radians(yaw)
    dx, dz = (
        round(-math.sin(rad) * blocks, 1) + 0.0,
        round(math.cos(rad) * blocks, 1) + 0.0,
    )
    shown = wrap(yaw)
    calls, outs = write_and_run(
        "code/face.ts",
        fill(FACE, yaw=yaw, maxMs=budget),
        1,
        f"ended limit; camera yaw {shown:g}; moved dx {dx:g} dz {dz:g}",
        View(yaw=shown, ground="1-5 ahead: 0 0 0 0 0"),
    )
    wrap_note = (
        " `aim` wraps 180 to -180, so the camera will read -180.0, which is the same direction."
        if yaw == 180
        else ""
    )
    steps = (
        Step(
            thinking=f"Camera yaw is absolute: 0 faces south, 90 west, 180 (or -180) north, -90 east, and the diagonals sit between, so {word} is {yaw}. `aim` takes that absolute yaw; `look` would turn by {yaw} from wherever I face now. Pitch 0 is level.{wrap_note} Walking forward moves along (-sin yaw, cos yaw) in (dx east, dz south); at about 4.3 blocks a second, {blocks} blocks is about {budget} ms.",
            text=f"Aiming at yaw {yaw} ({word}) and walking {blocks} blocks.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking=f"The State reads yaw {shown:.1f} ({compass(shown)}), and the walk moved dx {dx:g}, dz {dz:g}, which is {word}.",
            text=f"I faced {word} and walked about {blocks} blocks that way.",
        ),
    )
    return Scene(
        TOPIC,
        "face-compass",
        f"Face {word} and walk about {blocks} blocks in that direction.",
        180,
        steps,
        ANCHORS,
    )


def turn_to_place(rng: random.Random) -> Scene:
    name = rng.choice(TARGETS)
    camera = round(rng.uniform(60, 179), 1)
    turn_yaw = round(rng.uniform(40, 120), 1)
    turn_pitch = round(rng.uniform(-15, 35), 1)
    pitch = round(rng.uniform(-10, 10), 1)
    raw = round(camera + turn_yaw, 1)
    final = round(wrap(raw), 1)
    final_pitch = round(max(-90.0, min(90.0, pitch + turn_pitch)), 1)
    blocks = rng.randint(3, 4)
    calls, outs = write_and_run(
        "code/turn-to.ts",
        fill(TURN_TO, name=name),
        1,
        f"camera was {camera:g} {pitch:g}, turn {turn_yaw:g} {turn_pitch:g}; aimed yaw {raw:.1f} pitch {final_pitch:.1f}; camera now {final:g} {final_pitch:g}; crosshair {name} {blocks}",
        View(yaw=final, pitch=final_pitch, crosshair=(name, blocks)),
    )
    wrapped = (
        f"{raw}, past 180, so `aim` wrapped it to {final}: the same direction, since yaw runs from -180 up to 180"
        if raw != final
        else f"{raw}, already within -180 to 180"
    )
    steps = (
        Step(
            thinking="The `around` read gives each place a `turn`: the relative `look` that puts the crosshair on it, positive yaw right and positive pitch down. A program that may have turned the camera since the read should not reuse the turn as it is; it adds the turn to the camera read with it and `aim`s at the absolute angles: yaw = camera yaw + turn yaw, pitch = camera pitch + turn pitch, clamped to -90..90. `aim` wraps the yaw, so 170 + 30 = 200 is the same as -160. The program prints its numbers and checks the crosshair.",
            text=f"Turning to the {name} with an absolute aim computed from its `around` turn.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking=f"The camera was at yaw {camera:g}, the turn {turn_yaw:g}, so {wrapped}. The crosshair now meets the {name} {blocks} blocks away, within reach.",
            text=f"The crosshair is on the {name}, {blocks} blocks away.",
        ),
    )
    return Scene(
        TOPIC,
        "turn-to-place",
        f"Put your crosshair on the nearest {name}.",
        180,
        steps,
        ANCHORS,
    )


def relative_mistake(rng: random.Random) -> Scene:
    word = rng.choice([w for w in COMPASS if YAWS[w] != 0])
    target = YAWS[word]
    camera = round(rng.uniform(-179, 179), 1)
    while abs(wrap(camera + target) - wrap(target)) < 30:
        camera = round(rng.uniform(-179, 179), 1)
    turned = round(wrap(camera + target), 1)
    look = (
        'import { mcsdk } from "mcsdk";\n\nconst { core, bot } = mcsdk;\n\nawait core.takeControl();\nconst turned = await bot.look({ yaw: '
        + str(target)
        + ", pitch: 0 });\n\nif (turned.isErr()) throw new Error(`look: ${turned.error.code}`);\n"
    )
    first, first_out = write_and_run("code/face.ts", look, 1, "", View(yaw=turned))
    aim = (
        'import { mcsdk } from "mcsdk";\n\nconst { core, bot } = mcsdk;\n\nawait core.takeControl();\nconst aimed = await bot.aim({ yaw: '
        + str(target)
        + ", pitch: 0 });\n\nif (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}`);\n"
    )
    second, second_out = write_and_run(
        "code/face.ts", aim, 2, "", View(yaw=wrap(target))
    )
    steps = (
        Step(
            thinking=f"{word.capitalize()} is yaw {target}. Turning to it.",
            text=f"Turning to face {word}.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking=f"The State says yaw {turned:.1f} ({compass(turned)}), not {wrap(target):.1f}. `look` turns by relative degrees, so it added {target} to where I was facing, {camera}. For an absolute direction the call is `aim`, which works out the turn from wherever the camera is when the client applies it.",
            text="`look` is relative; using `aim` for the absolute yaw.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking=f"Yaw {wrap(target):.1f}, {compass(wrap(target))}: done.",
            text=f"I am facing {word}.",
        ),
    )
    return Scene(TOPIC, "relative-mistake", f"Face {word}.", 120, steps, ANCHORS)


SCENES = (face_compass, turn_to_place, relative_mistake)
