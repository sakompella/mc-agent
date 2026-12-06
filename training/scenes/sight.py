"""Relaxed sight (ADR-0052): read entities from the `around` read, not from the in-view `entities` that are empty when nothing is on screen."""

import random

from scenes.common import (
    ANIMALS,
    PLURAL,
    Scene,
    Step,
    View,
    fill,
    heading,
    many,
    rough,
    say_program,
    wrap,
    write_and_run,
)

TOPIC = "relaxed-sight"

ANCHORS = (
    (
        "mcsdk/README.md",
        "the blocks and entities in every direction that have a line of sight from the eyes within 48 blocks",
    ),
    ("mcsdk/README.md", "`entities` has at most 4 of each kind and 16 kinds"),
    (
        "mcsdk/README.md",
        "to mine or hit something named only here the program turns (`bot.look(place.turn)`) and walks until the crosshair is on it",
    ),
    ("docs/adr/human-approved/0052-relaxed-sight.md", "Knowing is not acting."),
)

LIST_AROUND = """import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe({ reads: ["around", "entities"] });

if (seen.isErr()) throw new Error(`${seen.error.kind}`);
const inView = seen.value.entities ?? [];
const all = seen.value.around?.entities ?? [];

console.log(`in view: ${inView.length}, in sight all around: ${all.length}`);
for (const { kind, blocks, heading, turn } of all) console.log(`${kind} ${blocks} ${heading} turn ${turn.yaw.toFixed(1)} ${turn.pitch.toFixed(1)}`);
"""

GO_TO = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const seen = await core.observe({ reads: ["around"] });

if (seen.isErr()) throw new Error(`${seen.error.kind}`);
const target = seen.value.around?.entities.find((entity) => entity.kind === "{{kind}}");

if (target === undefined) {
	console.log("no {{kind}} in sight");
	process.exit(0);
}

const turned = await bot.look({ yaw: target.turn.yaw, pitch: 0 });

if (turned.isErr()) throw new Error(`look: ${turned.error.code}: ${turned.error.hint}`);
const close = ({ state }: { state: { entities?: readonly { kind: string; blocks?: number }[] } }) => (state.entities ?? []).some((entity) => entity.kind === "{{kind}}" && (entity.blocks ?? 99) <= 2);
const walked = await bot.walk({ forward: 1, maxMs: {{maxMs}}, until: close });

if (walked.isErr()) throw new Error(`walk: ${walked.error.code}: ${walked.error.hint}`);
const after = await walked.value.after;

if (after.isErr()) throw new Error(`walk after: ${after.error.code}`);
const near = (after.value.state.entities ?? []).filter((entity) => entity.kind === "{{kind}}");

console.log(`ended ${after.value.endedBy}; {{kind}} in view: ${near.map((entity) => `${entity.blocks ?? "?"} ${entity.side}`).join(", ") || "none"}`);
"""

COUNT = """import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe({ reads: ["around"] });

if (seen.isErr()) throw new Error(`${seen.error.kind}`);
const counts = new Map<string, number>();

for (const { kind } of seen.value.around?.entities ?? []) counts.set(kind, (counts.get(kind) ?? 0) + 1);
console.log([...counts].map(([kind, count]) => `${kind} ${count}`).join(", ") || "nothing in sight");
"""

LOOK_COUNT = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const turned = await bot.look({ yaw: {{yaw}}, pitch: 10 });

if (turned.isErr()) throw new Error(`look: ${turned.error.code}: ${turned.error.hint}`);
const seen = await core.observe({ reads: ["entities"] });

if (seen.isErr()) throw new Error(`${seen.error.kind}`);
const shown = (seen.value.entities ?? []).filter((entity) => entity.kind === "{{kind}}");

console.log(`{{kind}} in view: ${shown.length}`);
"""


def _spot(rng: random.Random) -> tuple[float, float, float]:
    """A distance, and a turn that keeps the place out of the frame, so the in-view list is empty."""
    yaw = round(rng.choice((-1, 1)) * rng.uniform(60, 179), 1)
    return round(rng.uniform(7, 30), 1), yaw, round(rng.uniform(-4, 6), 1)


def find_entity(rng: random.Random) -> Scene:
    kind = rng.choice(ANIMALS)
    blocks, yaw, pitch = _spot(rng)
    camera = round(rng.uniform(-179, 179), 1)
    where = heading(yaw)
    start = View(
        yaw=camera,
        ground="1-5 ahead: 0 0 0 0 0",
        around=[f"{kind} {round(blocks)} {where}"],
    )
    listed, listed_out = write_and_run(
        "code/around.ts",
        LIST_AROUND,
        1,
        f"in view: 0, in sight all around: 1\n{kind} {blocks} {where} turn {yaw:.1f} {pitch:.1f}",
        start,
    )
    budget = max(2000, round(blocks / 4.3 * 1000) + 1500)
    end = View(
        yaw=round(wrap(camera + yaw), 1),
        nearby=[f"{kind} 2 ahead"],
        ground="1-5 ahead: 0 0 0 0 0",
        around=[f"{kind} 2 ahead"],
    )
    walk, walk_out = write_and_run(
        "code/go-to.ts",
        fill(GO_TO, kind=kind, maxMs=budget),
        2,
        f"ended until; {kind} in view: 2 ahead",
        end,
    )
    steps = (
        Step(
            thinking=f"I need a {kind}. `state.entities` and the State's `nearby` line list only what the frame shows, so an empty list there would only mean nothing is in front of me. The run has relaxed sight: the `around` read lists entities in every direction within 48 blocks, each with the turn that puts the crosshair on it. I print it, with the in-view count beside it for comparison.",
            text="Reading the `around` read for entities in every direction.",
            calls=listed,
            results=listed_out,
        ),
        Step(
            thinking=f"Nothing in view, and no `nearby` line in the State, yet one {kind} is in sight {blocks} blocks {where}. Had I trusted the empty in-view list I would have wandered. Knowing where it is does not act on it, so I turn by its relative turn ({yaw:.1f} yaw) with `bot.look`, keep the pitch level, and walk until the in-view entities show it within 2 blocks. At about 4.3 blocks a second, {blocks} blocks takes about {round(blocks / 4.3, 1)} s; I give the walk {budget} ms.",
            text=f"Turning toward the {kind} and walking up to it.",
            calls=walk,
            results=walk_out,
        ),
        Step(
            thinking=f"The walk ended on its condition and the {kind} is in view 2 blocks ahead, so I am next to it.",
            text=f"I am standing next to the {kind}, 2 blocks ahead of me.",
        ),
    )
    return Scene(
        TOPIC,
        "find-entity",
        f"Find a {kind} and stand next to it.",
        300,
        steps,
        ANCHORS,
    )


def count_entities(rng: random.Random) -> Scene:
    kind, other = rng.sample(ANIMALS, 2)
    count = rng.randint(1, 3)
    start = View(
        yaw=round(rng.uniform(-179, 179), 1),
        around=[
            f"{kind} {rng.randint(5, 20)} {rng.choice(('behind', 'left', 'behind-right'))}",
            f"{other} {rng.randint(5, 30)} right",
        ],
    )
    calls, outs = write_and_run(
        "code/count.ts", COUNT, 1, f"{kind} {count}, {other} {rng.randint(1, 4)}", start
    )
    said, said_out = write_and_run("code/say.ts", say_program(str(count)), 2, "", None)
    steps = (
        Step(
            thinking="I must count without the frame's help: `state.entities` covers only what is on screen. The `around` read lists entities all around within 48 blocks, at most 4 of a kind, so I count by kind from it instead of turning in circles.",
            text="Counting entities by kind from the `around` read.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking=f"{many(count, kind)} in sight, while the State shows no `nearby` line at all. Fewer than 4, so the cap of 4 per kind did not cut the list and the count is complete. The objective wants only the number in chat, so I say just that and no status line.",
            calls=said,
            results=said_out,
        ),
        Step(
            thinking="The message went out.",
            text=f"I see {many(count, kind)}; I said {count} in chat.",
        ),
    )
    return Scene(
        TOPIC,
        "count-entities",
        f"How many {PLURAL[kind]} can you see from where you stand? Say only the number in the game chat.",
        180,
        steps,
        ANCHORS,
    )


def capped_count(rng: random.Random) -> Scene:
    kind = rng.choice(ANIMALS)
    total = rng.randint(5, 8)
    yaw = round(rng.choice((-1, 1)) * rng.uniform(90, 170), 1)
    camera = round(rng.uniform(-179, 179), 1)
    start = View(yaw=camera, around=[f"{kind} {rng.randint(6, 14)} {heading(yaw)}"])
    first, first_out = write_and_run("code/count.ts", COUNT, 1, f"{kind} 4", start)
    turned = View(
        yaw=round(wrap(camera + yaw), 1),
        pitch=10.0,
        nearby=[
            f"{kind} {rough(8)} ahead",
            f"{kind} 10 left",
            f"{kind} 10 right",
            f"{total - 3} more",
        ],
    )
    second, second_out = write_and_run(
        "code/look-count.ts",
        fill(LOOK_COUNT, yaw=yaw, kind=kind),
        2,
        f"{kind} in view: {total}",
        turned,
    )
    steps = (
        Step(
            thinking="The `around` read lists entities in every direction, so I count from it first.",
            text="Counting from the `around` read.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking=f"Exactly 4 {PLURAL[kind]}: the `around` read keeps at most 4 of each kind, so 4 means at least 4. The herd is {heading(yaw)} (turn yaw {yaw}), so I turn to face it and count the {PLURAL[kind]} in the frame, which has no per-kind cap.",
            text=f"`around` caps at 4 per kind; turning to count the {PLURAL[kind]} in view.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking=f"{many(total, kind)} in the frame once I face the herd, more than the 4 `around` listed.",
            text=f"I count {many(total, kind)}: `around` listed 4 because it keeps at most 4 of a kind.",
        ),
    )
    return Scene(
        TOPIC,
        "capped-count",
        f"Count the {PLURAL[kind]} near you and report the number.",
        300,
        steps,
        ANCHORS,
    )


SCENES = (find_entity, count_entities, capped_count)
