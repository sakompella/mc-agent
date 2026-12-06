"""Crafting: `bot.craft` patterns on the inventory's 2x2 grid and an open crafting table, and the slot clicks of a crafting screen by hand."""

import random

from scenes.common import WOODS, Scene, Step, View, fill, status_step, write_and_run

TOPIC = "crafting-gui"

ANCHORS = (
    (
        "mcsdk/README.md",
        "A pattern of at most two rows and two columns uses the inventory's 2x2 grid",
    ),
    (
        "mcsdk/README.md",
        "a larger one needs an open crafting table (`WrongScreen` otherwise), which stays open",
    ),
    ("mcsdk/README.md", "The SDK knows no recipes: the pattern is the caller's"),
    (
        "mcsdk/README.md",
        "`screen` is the `screen.id` of the observation the click was chosen on",
    ),
    ("mcsdk/README.md", "a right click picks up half (rounded up)"),
)

CRAFT_HELPER = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

const craft = async (grid: (string | null)[][], label: string): Promise<string> => {
	const made = await bot.craft({ grid });

	if (made.isErr()) throw new Error(`${label}: ${made.error.code}: ${made.error.hint}`);
	const after = await made.value.after;

	if (after.isErr()) throw new Error(`${label} after: ${after.error.code}: ${after.error.hint}`);
	const gained = after.value.changed.inventory.filter((slot) => slot.to !== undefined).map((slot) => `${slot.to?.name} x${slot.to?.count}`);

	console.log(`${label}: ${after.value.endedBy}; now ${gained.join(", ") || "nothing new"}`);
	return after.value.endedBy;
};

await core.takeControl();
"""

TABLE = (
    CRAFT_HELPER
    + """if ((await craft([["{{wood}}_log"]], "planks")) !== "done") process.exit(1);
await craft([["{{wood}}_planks", "{{wood}}_planks"], ["{{wood}}_planks", "{{wood}}_planks"]], "table");
"""
)

PICKAXE = (
    CRAFT_HELPER
    + """if ((await craft([["{{wood}}_planks"], ["{{wood}}_planks"]], "sticks")) !== "done") process.exit(1);
const equipped = await bot.equip("crafting_table");

if (equipped.isErr()) throw new Error(`equip: ${equipped.error.code}: ${equipped.error.hint}`);
const aimed = await bot.aim({ yaw: {{yaw}}, pitch: 55 });

if (aimed.isErr()) throw new Error(`aim: ${aimed.error.code}`);
const placed = await bot.interact({ click: "use" });

if (placed.isErr()) throw new Error(`place: ${placed.error.code}: ${placed.error.hint}`);
const shown = await placed.value.after;

if (shown.isErr() || !shown.value.changed.hotbar.some((count) => count.item === "crafting_table" && count.to < count.from)) throw new Error("the table was not placed");
const opened = await bot.interact({ click: "use" });

if (opened.isErr()) throw new Error(`open: ${opened.error.code}: ${opened.error.hint}`);
const screen = await opened.value.after;

if (screen.isErr() || screen.value.changed.screen?.to?.kind !== "crafting") throw new Error("no crafting screen opened");
await craft([["{{wood}}_planks", "{{wood}}_planks", "{{wood}}_planks"], [null, "stick", null], [null, "stick", null]], "pickaxe");
"""
)

CLICKS = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
const before = await core.observe();

if (before.isOk() && before.value.screen?.kind !== "game") await core.interact({ key: "close-screen" });
const opened = await core.interact({ key: "inventory" });

if (opened.isErr()) throw new Error(`open: ${opened.error.kind}`);
await mcsdk.waitFor((input) => input.kind === "event" && input.event.kind === "screen.changed" && input.event.screen?.kind === "inventory", { timeoutMs: 2000 });
const seen = await core.observe();

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
const screen = seen.value.screen?.id;
const from = seen.value.slots.find((slot) => slot.item?.name === "{{wood}}_planks" && slot.item.count >= 4);

if (screen === undefined || from === undefined) throw new Error("no inventory screen, or fewer than 4 planks in one stack");
const click = async (target: { group: (typeof from)["group"]; index: number }, button: "left" | "right", shift = false) => {
	const clicked = await bot.gui.click({ target, button, shift, screen });

	if (clicked.isErr()) throw new Error(`click ${target.group} ${target.index}: ${clicked.error.code}: ${clicked.error.hint}`);
};

await click(from, "left");
for (const index of [0, 1, 2, 3]) await click({ group: "crafting", index }, "right");
await click(from, "left");
const laid = await core.observe();

if (laid.isErr()) throw new Error(`observe: ${laid.error.kind}`);
const result = laid.value.slots.find((slot) => slot.group === "result")?.item;

console.log(`grid: ${laid.value.slots.filter((slot) => slot.group === "crafting").map((slot) => slot.item?.count ?? 0).join(" ")}; result: ${result === undefined ? "empty" : `${result.name} x${result.count}`}`);
if (result?.name === "crafting_table") await click({ group: "result", index: 0 }, "left", true);
await core.interact({ key: "close-screen" });
"""

WRONG_CLICKS = """import { mcsdk } from "mcsdk";

const { core, bot } = mcsdk;

await core.takeControl();
await core.interact({ key: "inventory" });
await mcsdk.waitFor((input) => input.kind === "event" && input.event.kind === "screen.changed" && input.event.screen?.kind === "inventory", { timeoutMs: 2000 });
const seen = await core.observe();

if (seen.isErr()) throw new Error(`observe: ${seen.error.kind}`);
const screen = seen.value.screen?.id ?? 0;
const from = seen.value.slots.find((slot) => slot.item?.name === "{{wood}}_planks");

if (from === undefined) throw new Error("no planks");
await bot.gui.click({ target: from, screen });
for (const index of [0, 1, 2, 3]) await bot.gui.click({ target: { group: "crafting", index }, screen });
const laid = await core.observe();

if (laid.isErr()) throw new Error(`observe: ${laid.error.kind}`);
console.log(`grid: ${laid.value.slots.filter((slot) => slot.group === "crafting").map((slot) => slot.item?.count ?? 0).join(" ")}; result: ${laid.value.slots.find((slot) => slot.group === "result")?.item?.name ?? "empty"}`);
"""


def table_from_logs(rng: random.Random) -> Scene:
    wood = rng.choice(WOODS)
    logs = rng.randint(2, 6)
    start = View(yaw=round(rng.uniform(-179, 179), 1), hotbar=[(f"{wood}_log", logs)])
    calls, outs = write_and_run(
        "code/table.ts",
        fill(TABLE, wood=wood),
        2,
        f"planks: done; now {wood}_planks x4\ntable: done; now crafting_table x1",
        View(yaw=start.yaw, hotbar=[(f"{wood}_log", logs - 1), ("crafting_table", 1)]),
    )
    steps = (
        status_step(
            start,
            "A crafting table comes from planks, and planks from logs. First, what do I hold?",
            "Checking what I hold.",
        ),
        Step(
            thinking=f"The hotbar has {logs} {wood}_log. The SDK knows no recipes, so the patterns are mine: one log anywhere in the grid makes 4 {wood}_planks, and 4 planks filling a 2x2 grid make a crafting table. Both patterns are at most 2x2, so `bot.craft` lays them in the inventory's own grid and opens and closes the inventory itself. I check `endedBy`: `done` took the result, `no-result` means the grid made nothing.",
            text="Crafting planks, then a crafting table, with `bot.craft` on the 2x2 grid.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking="Both crafts ended `done`, and the hotbar now shows the crafting table.",
            text="I made a crafting table from one log via 4 planks.",
        ),
    )
    return Scene(
        TOPIC, "table-from-logs", "Make a crafting table.", 300, steps, ANCHORS
    )


def pickaxe_at_table(rng: random.Random) -> Scene:
    wood = rng.choice(WOODS)
    planks = rng.randint(6, 12)
    yaw = round(rng.uniform(-179, 179), 1)
    start = View(
        yaw=yaw,
        hotbar=[(f"{wood}_planks", planks), ("crafting_table", 1)],
        ground="1-5 ahead: 0 0 0 0 0",
    )
    calls, outs = write_and_run(
        "code/pickaxe.ts",
        fill(PICKAXE, wood=wood, yaw=yaw),
        2,
        "sticks: done; now stick x4\npickaxe: done; now wooden_pickaxe x1",
        View(
            yaw=yaw,
            pitch=55.0,
            screen='crafting "Crafting"',
            crosshair=("crafting_table", 2),
        ),
    )
    steps = (
        status_step(
            start,
            "A wooden pickaxe needs planks and sticks at a crafting table. First, what do I hold and where do I face?",
            "Checking what I hold.",
        ),
        Step(
            thinking=f"I hold {planks} {wood}_planks and a crafting_table, facing yaw {yaw}. A wooden pickaxe is three {wood}_planks across the top row and two sticks down the middle column: a 3x3 pattern, which needs an open crafting table; from the game screen `bot.craft` refuses it as `wrong_screen`. Sticks are two planks stacked, a 2x2 pattern, so I make them first on the inventory grid. Then I place the table: equip it, aim down at the ground ahead so the crosshair meets a block in reach, and use. Using it again opens the crafting screen, which I confirm from `changed.screen` before laying the pickaxe.",
            text="Making sticks, placing and opening the crafting table, then crafting the pickaxe on its 3x3 grid.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking="Sticks and pickaxe both ended `done`. The crafting screen stays open after `bot.craft`; I close it before I walk anywhere.",
            text="I crafted a wooden pickaxe at the table I placed.",
        ),
    )
    return Scene(
        TOPIC, "pickaxe-at-table", "Make a wooden pickaxe.", 300, steps, ANCHORS
    )


def clicks_by_hand(rng: random.Random) -> Scene:
    wood = rng.choice(WOODS)
    planks = rng.randint(5, 16)
    slot = rng.randint(0, 3)
    wrong, wrong_out = write_and_run(
        "code/clicks.ts",
        fill(WRONG_CLICKS, wood=wood),
        1,
        f"grid: {planks} 0 0 0; result: empty",
        View(screen="inventory"),
    )
    calls, outs = write_and_run(
        "code/clicks.ts",
        fill(CLICKS, wood=wood),
        2,
        "grid: 1 1 1 1; result: crafting_table x1",
        View(
            hotbar=[("dirt", 0)] * slot
            + [(f"{wood}_planks", planks - 4), ("crafting_table", 1)],
            selected=slot,
        ),
    )
    steps = (
        Step(
            thinking="I will lay the crafting table by hand with `gui.click` on the inventory screen: pick up the planks, put them on the four cells of the 2x2 crafting grid, and take the result.",
            text="Laying the 2x2 grid with slot clicks.",
            calls=wrong,
            results=wrong_out,
        ),
        Step(
            thinking=f"All {planks} planks landed in crafting cell 0 and the other cells are empty, so there is no result. A left click puts down everything on the cursor; it is a right click that puts down one item. I also never checked the clicks' results or the screen id. The fixed sequence: left click the planks stack to pick it all up, right click crafting 0 to 3 to place one in each, left click the planks slot to put the rest back so the cursor is empty, then shift-click the result to take the table. Every click carries the `screen.id` it was chosen on, so a click on a screen that changed is refused as `stale` instead of landing somewhere else. Closing the inventory puts what lies in its crafting grid back into the inventory, so the program closes the screen first and opens it fresh.",
            text="A left click drops the whole stack; right-click one plank per cell instead.",
            calls=calls,
            results=outs,
        ),
        Step(
            thinking="One plank in each cell, the result showed a crafting table, and the shift-click moved it to the hotbar.",
            text="The crafting table is made and in my hotbar.",
        ),
    )
    return Scene(TOPIC, "clicks-by-hand", "Make a crafting table.", 300, steps, ANCHORS)


SCENES = (table_from_logs, pickaxe_at_table, clicks_by_hand)
