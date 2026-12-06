"""Jump-pillar placement: look straight down, jump, and use near the top of the jump, so the block goes where the feet were; and digging down the same way."""

import random

from scenes.common import Scene, Step, View, fill, write_and_run

TOPIC = "jump-pillar"

ANCHORS = (
    (
        "mcsdk/README.md",
        "`aim({ yaw, pitch })` points the camera at an absolute direction",
    ),
    ("mcsdk/README.md", "pitch -90 (straight up) to 90 (straight down)"),
    (
        "mcsdk/README.md",
        "`move({ forward, strafe, gait?, jump?, durationMs })` holds keys for `durationMs`",
    ),
    ("mcsdk/README.md", "Each action observes, sends `core`'s action"),
    ("mcsdk/README.md", "It never digs, bridges, pillars or finds a path"),
    (
        "mcsdk/README.md",
        "A next block with the same id reads as the same crosshair, so `mine` keeps digging until the id differs",
    ),
)

BLOCKS = ("dirt", "cobblestone", "oak_planks", "netherrack")

PILLAR = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const equipped = await bot.equip("{{block}}");

if (equipped.isErr()) throw new Error(`equip: ${equipped.error.code}: ${equipped.error.hint}`);
const held = async (): Promise<number> => {
	const seen = await core.observe();

	if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
	return (seen.value.hotbar?.slots ?? []).reduce((sum, stack) => sum + (stack?.name === "{{block}}" ? stack.count : 0), 0);
};

const start = await core.observe();

if (start.isErr()) throw new Error(`observe: ${start.error.kind}`);
const aimed = await bot.aim({ yaw: start.value.camera?.yaw ?? 0, pitch: 90 });

if (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}: ${aimed.error.hint}`);
let placed = 0;

for (let step = 1; step <= {{count}}; step += 1) {
	const before = await held();
	{{place}}
	await Bun.sleep(350);
	if ((await held()) >= before) {
		console.log(`step ${step}: nothing placed`);
		break;
	}
	placed += 1;
	{{narrate}}
}

console.log(`placed ${placed} of {{count}}`);
"""

JUMP_PLACE = """const jumped = await core.move({ forward: 0, strafe: 0, jump: true, durationMs: 100 });

	if (jumped.isErr()) throw new Error(`jump: ${jumped.error.kind}`);
	await Bun.sleep({{delay}});
	const used = await core.interact({ click: "use" });

	if (used.isErr()) throw new Error(`use: ${used.error.kind}`);"""

STAND_PLACE = """const used = await core.interact({ click: "use" });

	if (used.isErr()) throw new Error(`use: ${used.error.kind}`);"""

LATE_PLACE = """const jumped = await core.move({ forward: 0, strafe: 0, jump: true, durationMs: 100 });

	if (jumped.isErr()) throw new Error(`jump: ${jumped.error.kind}`);
	await Bun.sleep(700);
	const used = await core.interact({ click: "use" });

	if (used.isErr()) throw new Error(`use: ${used.error.kind}`);"""

SAY_STEP = """const said = await core.say(`climbed ${step} of {{count}}`);

	if (said.isErr()) throw new Error(`say: ${said.error.kind}`);"""

DIG = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const start = await core.observe();

if (start.isErr()) throw new Error(`observe: ${start.error.kind}`);
const aimed = await bot.aim({ yaw: start.value.camera?.yaw ?? 0, pitch: 90 });

if (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}: ${aimed.error.hint}`);
let dug = 0;

for (let step = 1; step <= {{count}}; step += 1) {
	const mined = await bot.hold("attack", { until: ({ changed }) => changed.hotbar.some((count) => count.to > count.from), maxMs: 6000 });

	if (mined.isErr()) {
		console.log(`step ${step}: ${mined.error.code}: ${mined.error.hint}`);
		break;
	}
	const after = await mined.value.after;

	if (after.isErr() || !after.value.changed.hotbar.some((count) => count.to > count.from)) {
		console.log(`step ${step}: no block came into the hotbar`);
		break;
	}
	dug += 1;
	const said = await core.say(`dug ${dug} down`);

	if (said.isErr()) throw new Error(`say: ${said.error.kind}`);
	await Bun.sleep(500);
}

console.log(`dug ${dug} of {{count}}`);
"""


def _pillar(block: str, count: int, place: str, narrate: bool) -> str:
    return fill(
        PILLAR,
        block=block,
        count=count,
        place=place,
        narrate=fill(SAY_STEP, count=count) if narrate else "",
    )


def pillar_up(rng: random.Random) -> Scene:
    block = rng.choice(BLOCKS)
    count = rng.randint(3, 8)
    have = count + rng.randint(1, 20)
    yaw = round(rng.uniform(-179, 179), 1)
    calls, outs = write_and_run(
        "code/pillar.ts",
        _pillar(block, count, fill(JUMP_PLACE, delay=150), False),
        1,
        f"placed {count} of {count}",
        View(yaw=yaw, pitch=90.0, crosshair=(block, 1), hotbar=[(block, have - count)]),
    )
    steps = (
        Step(
            thinking=f"No SDK step pillars, so I write it. A block placed on the top face of the block under me goes into the space my feet stand in, and the game refuses that while I stand there. So: equip the {block}, `aim` to pitch 90 (absolute, straight down) keeping my yaw, then for each block jump and use while my feet are above the old top. A jump puts the feet more than one block up from about the third to the eighth tick, 150 to 400 ms after takeoff, highest near 250 ms. `core.move` with jump resolves near its 100 ms release, so I wait 150 ms more and click. I use `core.interact`, not `bot.interact`: the bot action observes before it sends, which can cost a frame in the middle of the jump. I count the {block} in the hotbar before and after each try, so a miss stops the loop instead of being counted.",
            text=f"Pillaring up {count} blocks: straight down, jump, place near the top of the jump.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking=f"Every try took one {block} from the hotbar, so all {count} blocks went under me, and the crosshair now meets the {block} 1 block below.",
            text=f"I pillared up {count} blocks.",
        ),
    )
    return Scene(
        TOPIC,
        "pillar-up",
        f"Build a pillar {count} blocks high under yourself with the {block} you hold.",
        300,
        steps,
        ANCHORS,
    )


def pillar_debug(rng: random.Random) -> Scene:
    block = rng.choice(BLOCKS)
    count = rng.randint(3, 6)
    have = count + rng.randint(2, 16)
    late = rng.random() < 0.5
    yaw = round(rng.uniform(-179, 179), 1)
    first, first_out = write_and_run(
        "code/pillar.ts",
        _pillar(block, count, LATE_PLACE if late else STAND_PLACE, False),
        1,
        "step 1: nothing placed\nplaced 0 of " + str(count),
        View(yaw=yaw, pitch=90.0, crosshair=("grass_block", 1), hotbar=[(block, have)]),
    )
    fixed, fixed_out = write_and_run(
        "code/pillar.ts",
        _pillar(block, count, fill(JUMP_PLACE, delay=150), False),
        2,
        f"placed {count} of {count}",
        View(yaw=yaw, pitch=90.0, crosshair=(block, 1), hotbar=[(block, have - count)]),
    )
    why = (
        "I clicked 700 ms after the jump, when I had already landed: a jump is back on the ground about 450 ms after takeoff, so the block again had to go into the space my feet stand in"
        if late
        else "I clicked use while standing: looking straight down, the new block goes on top of the block under me, into the space my feet fill, and the game refuses it"
    )
    steps = (
        Step(
            thinking=f"Pillar up with the {block}: look straight down and place it under me, checking the hotbar count after each try.",
            text="Placing blocks under me.",
            calls=first,
            results=first_out,
        ),
        Step(
            thinking=f"Nothing placed and the {block} count did not drop. {why}. The block can only go there while my feet are above that space, which in a jump is from about 150 to 400 ms after takeoff. `core.move` with jump resolves near its 100 ms release, so 150 ms after it is near the top of the jump. Same loop, jump first, click then.",
            text="The block can only go under me mid-jump; jumping first and clicking near the top.",
            calls=fixed,
            results=fixed_out,
        ),
        Step(
            thinking=f"Each of the {count} tries took one {block} from the hotbar, so the pillar is {count} high.",
            text=f"Fixed the timing: the pillar is {count} blocks high.",
        ),
    )
    return Scene(
        TOPIC,
        "pillar-debug",
        f"Pillar up {count} blocks with your {block}.",
        300,
        steps,
        ANCHORS,
    )


def dig_and_climb(rng: random.Random) -> Scene:
    count = rng.randint(3, 5)
    yaw = round(rng.uniform(-179, 179), 1)
    dug, dug_out = write_and_run(
        "code/dig.ts",
        fill(DIG, count=count),
        1,
        f"dug {count} of {count}",
        View(yaw=yaw, pitch=90.0, crosshair=("dirt", 1), hotbar=[("dirt", count)]),
    )
    climb, climb_out = write_and_run(
        "code/pillar.ts",
        _pillar("dirt", count, fill(JUMP_PLACE, delay=150), True),
        2,
        f"placed {count} of {count}",
        View(yaw=yaw, pitch=90.0, crosshair=("dirt", 1)),
    )
    steps = (
        Step(
            thinking="Dig down first. With the camera straight down (absolute `aim`, pitch 90) the crosshair meets the block under my feet; breaking it drops me into its place. `bot.mine` would not stop there: the next block down has the same id, which reads as the same crosshair, so it keeps digging. I hold attack with `bot.hold` until a hotbar count rises instead, one block per step. I say each step in chat only after the program sees it happen, a dirt block arriving in the hotbar, so no line claims a step that did not happen.",
            text=f"Digging {count} blocks straight down, saying each one after it is verified.",
            calls=dug,
            results=dug_out,
        ),
        Step(
            thinking=f"{count} blocks down and {count} dirt in the hotbar. Now climb back with them: still straight down, jump, click use about 150 ms after the jump's 100 ms move resolves, so each block goes where my feet were. Each placement is checked by the hotbar count before its chat line.",
            text="Pillaring back up with the dirt I dug.",
            calls=climb,
            results=climb_out,
        ),
        Step(
            thinking=f"All {count} dirt went back under me, so I am at the surface again, and each step went to chat after it was verified.",
            text=f"I dug down {count} blocks and pillared back up, saying each step in chat.",
        ),
    )
    return Scene(
        TOPIC,
        "dig-and-climb",
        f"Dig straight down {count} blocks, then climb back out by pillaring up with the dirt you dug, and say each step in the game chat as you do it.",
        600,
        steps,
        ANCHORS,
    )


SCENES = (pillar_up, pillar_debug, dig_and_climb)
