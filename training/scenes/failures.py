"""SDK failures: check every result, branch on a bot error's `code` and follow its `hint`, read a plumbing error's `kind`, and back off instead of retrying in a loop."""

import random

from scenes.common import (
    ANIMALS,
    Scene,
    Step,
    View,
    fill,
    rough,
    status_step,
    wrap,
    write_and_run,
)

TOPIC = "failure-codes"

ANCHORS = (
    ("mcsdk/README.md", "Branch on `code`; `kind` stays for what the error is"),
    ("mcsdk/README.md", "An `Err` the program never checks or reads fails nothing"),
    (
        "mcsdk/README.md",
        "Each execution may be refused 32 times in a fixed 1000 ms window",
    ),
    (
        "mcsdk/README.md",
        "`ReadOff` | validation | `observe` asked for a helper read this run has off",
    ),
    ("mcsdk/src/failures.ts", "the block is too far: walk closer, then mine again"),
    ("mcsdk/src/failures.ts", "call core.takeControl() first, then call again"),
    (
        "sandbox/src/broker-sandbox.ts",
        "is off in this run. A run's helper reads are fixed when the run starts",
    ),
)

ORES = ("stone", "coal_ore", "iron_ore", "oak_log", "dirt")

MINE = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const tryMine = async () => {
	const mined = await bot.mine();

	if (mined.isErr()) return mined.error;
	const after = await mined.value.after;

	if (after.isErr()) return after.error;
	console.log(`mined: ${after.value.endedBy}; dropped ${after.value.dropped.map((drop) => drop.name ?? "?").join(", ") || "nothing seen"}`);
	return undefined;
};

const first = await tryMine();

if (first !== undefined) {
	console.log(`first try: ${first.code}: ${first.hint}`);
	switch (first.code) {
		case "out_of_reach": {
			const walked = await bot.walk({ forward: 1, maxMs: 3000, until: ({ state }) => state.crosshair?.kind === "target" });

			if (walked.isErr()) throw new Error(`walk: ${walked.error.code}: ${walked.error.hint}`);
			break;
		}
		case "not_found": {
			const looked = await bot.look({ yaw: 0, pitch: 25 });

			if (looked.isErr()) throw new Error(`look: ${looked.error.code}: ${looked.error.hint}`);
			break;
		}
		default:
			throw new Error(`${first.code}: ${first.hint}`);
	}
	const second = await tryMine();

	if (second !== undefined) throw new Error(`second try: ${second.code}: ${second.hint}`);
}
"""

NO_CONTROL = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;
{{take}}
const walked = await bot.walk({ forward: 1, maxMs: {{maxMs}} });

if (walked.isErr()) throw new Error(`walk: ${walked.error.code}: ${walked.error.hint}`);
const after = await walked.value.after;

if (after.isErr()) throw new Error(`walk after: ${after.error.code}`);
console.log(`walk ended ${after.value.endedBy}`);
"""

UNCHECKED = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
await bot.craft({ grid: [["{{wood}}_planks", "{{wood}}_planks", "{{wood}}_planks"], [null, "stick", null], [null, "stick", null]] });
"""

CHECKED = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const made = await bot.craft({ grid: [["{{wood}}_planks", "{{wood}}_planks", "{{wood}}_planks"], [null, "stick", null], [null, "stick", null]] });

if (made.isErr()) {
	console.log(`craft: ${made.error.kind} ${made.error.code}: ${made.error.hint}`);
	process.exit(1);
}
const after = await made.value.after;

console.log(after.isOk() ? `craft: ${after.value.endedBy}` : `craft after: ${after.error.code}`);
"""

READ_OFF = """import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe({ reads: ["around"] });

if (seen.isErr()) {
	console.log(seen.error.kind === "ReadOff" ? `ReadOff: ${seen.error.message}` : seen.error.kind);
	process.exit(1);
}
console.log(JSON.stringify(seen.value.around?.entities ?? []));
"""

SCAN = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
for (let quarter = 0; quarter < 4; quarter += 1) {
	const seen = await core.observe({ reads: ["entities"] });

	if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
	const shown = (seen.value.entities ?? []).filter((entity) => entity.kind === "{{kind}}");

	console.log(`yaw ${seen.value.camera?.yaw}: ${shown.map((entity) => `${entity.blocks ?? "far"}`).join(", ") || "none"}`);
	if (shown.length > 0) break;
	const turned = await bot.look({ yaw: 90, pitch: 0 });

	if (turned.isErr()) throw new Error(`look: ${turned.error.code}: ${turned.error.hint}`);
}
"""


def mine_branches(rng: random.Random) -> Scene:
    block = rng.choice(ORES)
    far = rng.randint(5, 7)
    yaw = round(rng.uniform(-179, 179), 1)
    calls, outs = write_and_run(
        "code/mine.ts",
        MINE,
        1,
        f"first try: out_of_reach: the block is too far: walk closer, then mine again\nmined: until; dropped {block if block != 'stone' else 'cobblestone'}",
        View(
            yaw=yaw,
            pitch=12.0,
            crosshair=None,
            hotbar=[
                ("wooden_pickaxe", 1),
                ("cobblestone" if block == "stone" else block, 1),
            ],
        ),
    )
    steps = (
        Step(
            thinking=f"The {block} is {far} blocks ahead, so the first `bot.mine` may be refused. Every bot error carries a `code` from a closed set and a `hint` naming the next call, so the program branches on the code: `out_of_reach` walks forward until the crosshair meets a target in reach, `not_found` tilts the camera down, and any other code stops the program with its hint instead of guessing. Each result is checked; an unchecked `Err` fails nothing and the program would exit 0 having done nothing.",
            text=f"Mining the {block}, branching on the failure code.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking="The first try was `out_of_reach`, the walk brought it into reach, and the second mine ended on its condition with the drop seen.",
            text=f"Mined the {block} after walking into reach.",
        ),
    )
    return Scene(
        TOPIC,
        "mine-branches",
        f"Mine the {block} about {far} blocks in front of you.",
        180,
        steps,
        ANCHORS,
    )


def missing_control(rng: random.Random) -> Scene:
    budget = rng.randint(1500, 4000)
    yaw = round(rng.uniform(-179, 179), 1)
    first, first_out = write_and_run(
        "code/walk.ts",
        fill(NO_CONTROL, take="", maxMs=budget),
        1,
        "error: walk: no_control: call core.takeControl() first, then call again",
        View(yaw=yaw),
        code=1,
    )
    second, second_out = write_and_run(
        "code/walk.ts",
        fill(NO_CONTROL, take="\nawait core.takeControl();", maxMs=budget),
        2,
        "walk ended limit",
        View(yaw=yaw, ground="1-5 ahead: 0 0 0 0 0"),
    )
    steps = (
        Step(
            thinking=f"A short walk forward, {budget} ms, checking the result.",
            text="Walking forward.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking="Refused with `no_control`, and the hint says what to do: each process takes control itself with `core.takeControl()`, and its control ends when the process ends, so every program that sends input starts with it. Programs that only read (observe, state) leave it out so they do not take control from another.",
            text="Each program must take control itself; adding `core.takeControl()`.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking="The walk ran to its limit.",
            text=f"Walked forward for {budget} ms.",
        ),
    )
    return Scene(
        TOPIC, "missing-control", "Walk forward a few blocks.", 120, steps, ANCHORS
    )


def unchecked_err(rng: random.Random) -> Scene:
    wood = rng.choice(("oak", "birch", "spruce"))
    start = View(
        yaw=round(rng.uniform(-179, 179), 1),
        hotbar=[(f"{wood}_planks", 6), ("stick", 4)],
    )
    first, first_out = write_and_run(
        "code/pick.ts", fill(UNCHECKED, wood=wood), 2, "", None
    )
    second, second_out = write_and_run(
        "code/pick.ts",
        fill(CHECKED, wood=wood),
        3,
        "craft: WrongScreen wrong_screen: open or close screens as the message says (a key press, inventory or close-screen, does it; a crafting table opens when you use it), then call again",
        None,
        code=1,
    )
    steps = (
        status_step(
            start, "A wooden pickaxe: first, what do I hold?", "Checking what I hold."
        ),
        Step(
            thinking="I hold planks and sticks: craft the wooden pickaxe.",
            text="Crafting a wooden pickaxe.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking="Exit 0, no output, and no new State lines, so nothing changed: the hotbar still has the planks and sticks. The craft returned a Result I never looked at, and an unchecked `Err` fails nothing, so the program exited 0 with nothing done. I print the error's kind, code and hint.",
            text="The craft failed silently because I never checked its result; printing the error.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking="`wrong_screen`: a 3x3 pattern needs an open crafting table, and I am on the game screen with no table. Next I make one from 4 planks on the 2x2 grid, place it, use it to open its screen, and lay the pickaxe there.",
            text="The pickaxe needs an open crafting table; making and opening one first.",
        ),
    )
    return Scene(TOPIC, "unchecked-err", "Make a wooden pickaxe.", 300, steps, ANCHORS)


def read_off(rng: random.Random) -> Scene:
    kind = rng.choice(ANIMALS)
    yaw = round(rng.uniform(-179, 179), 1)
    quarter = rng.randint(1, 3)
    first, first_out = write_and_run(
        "code/around.ts",
        READ_OFF,
        1,
        "ReadOff: the helper read around is off in this run. A run's helper reads are fixed when the run starts, and nothing inside the run can turn one on. On in this run: heightGrid, crosshair, entities, visibleSurfaces",
        View(yaw=yaw),
        code=1,
    )
    yaws = [round(wrap(yaw + 90 * n), 1) for n in range(quarter + 1)]
    blocks, side = rng.randint(4, 12), rng.choice(("left", "ahead", "right"))
    lines = [f"yaw {value:g}: none" for value in yaws[:-1]] + [
        f"yaw {yaws[-1]:g}: {blocks}"
    ]
    second, second_out = write_and_run(
        "code/scan.ts",
        fill(SCAN, kind=kind),
        2,
        "\n".join(lines),
        View(yaw=yaws[-1], nearby=[f"{kind} {rough(blocks)} {side}"]),
    )
    steps = (
        Step(
            thinking=f"Looking for a {kind} with the `around` read.",
            text="Reading `around`.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking=f"`ReadOff`: this run has screen sight, so `around` is off and stays off; the message lists the reads that are on. A plumbing error has a `kind`, and the bot steps add a `code` (`read_off` here). With only the frame's `entities`, I have to turn to see: four quarter turns of 90 degrees cover every direction, stopping at the first quarter that shows a {kind}.",
            text="`around` is off in this run; scanning with quarter turns and the in-view entities.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking=f"Found after {quarter} quarter turn{'s' if quarter > 1 else ''}; the {kind} is in view now.",
            text=f"A {kind} is in view after {quarter * 90} degrees of turning.",
        ),
    )
    return Scene(TOPIC, "read-off", f"Find a {kind}.", 180, steps, ANCHORS)


def retry_storm(rng: random.Random) -> Scene:
    loop = (
        'import { mcsdk } from "mcsdk";\n\nconst { core } = mcsdk;\n\nawait core.takeControl();\nfor (;;) {\n\tconst used = await core.interact({ click: "use" });\n\n'
        "\tif (used.isOk()) break;\n\tconsole.log(used.error.kind);\n}\n"
    )
    first, first_out = write_and_run(
        "code/use.ts",
        loop,
        1,
        "Busy\nBusy\nBusy\nClientGone\nClientGone\nClientGone",
        None,
    )
    patient = (
        'import { mcsdk } from "mcsdk";\n\nconst { core } = mcsdk;\n\nawait core.takeControl();\nfor (let attempt = 1; attempt <= 3; attempt += 1) {\n\tconst used = await core.interact({ click: "use" });\n\n'
        '\tif (used.isOk()) {\n\t\tconsole.log(`used on attempt ${attempt}`);\n\t\tbreak;\n\t}\n\tconsole.log(`attempt ${attempt}: ${used.error.kind}`);\n\tif (used.error.kind === "ClientGone") process.exit(1);\n\tawait Bun.sleep(1000);\n}\n'
    )
    second, second_out = write_and_run(
        "code/use.ts", patient, 2, "attempt 1: Busy\nused on attempt 2", None
    )
    steps = (
        Step(
            thinking="Use the block in front of me, retrying until it goes through.",
            text="Using the block, with retries.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking="The loop retried with no pause. Each execution may be refused 32 times in a 1000 ms window; past that the broker answers `Busy`, disconnects the execution and releases its control, and every later call is `ClientGone`. A retry loop that never waits turns one refusal into a dead program. The fix: a few attempts with a second between them, and stop at `ClientGone`.",
            text="Tight retries hit the refusal limit and lost the connection; retrying at most 3 times, a second apart.",
            calls=second,
            results=second_out,
        ),
        Step(
            thinking="It went through on the second attempt after one `Busy`.",
            text="The use went through on the second attempt.",
        ),
    )
    return Scene(
        TOPIC, "retry-storm", "Use the chest in front of you.", 120, steps, ANCHORS
    )


SCENES = (mine_branches, missing_control, unchecked_err, read_off, retry_storm)
