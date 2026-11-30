import { Result } from "better-result";
import { present } from "./present.ts";
import { aborted, badArgument, guardBetween, type InnerStep, seenOf, type StepKit, stepAfter, type Stepped } from "./steps.ts";
import type { Applied, Key, Observation, Outcome, PlumbingError, ScreenKind, Slot } from "./public.ts";
import type { BotProblem, CraftGrid, Guards, SlotPlace, StepControl, StepEnd } from "./public-bot.ts";

/** One click of a menu run. */
type Click = { target: SlotPlace; button: "left" | "right"; shift?: boolean };

const HOTBAR_KEYS = ["hotbar-1", "hotbar-2", "hotbar-3", "hotbar-4", "hotbar-5", "hotbar-6", "hotbar-7", "hotbar-8", "hotbar-9"] as const satisfies readonly Key[];

/** How long `craft` waits, once the grid is laid, for a frame to show the result. */
const RESULT_WAIT_MS = 1000;

const MENU_SCREENS: readonly ScreenKind[] = ["inventory", "container", "crafting"];

const placeOf = ({ group, index }: SlotPlace): SlotPlace => ({ group, index });

const left = (slot: SlotPlace): Click => ({ target: placeOf(slot), button: "left" });

const right = (slot: SlotPlace): Click => ({ target: placeOf(slot), button: "right" });

const shifted = (slot: SlotPlace): Click => ({ target: placeOf(slot), button: "left", shift: true });

const same = (a: SlotPlace, b: SlotPlace): boolean => a.group === b.group && a.index === b.index;

const own = (slot: Slot): boolean => slot.group === "hotbar" || slot.group === "inventory";

export const wrongScreen = (seen: Observation, message: string): BotProblem => present({ kind: "WrongScreen", phase: "validation", screen: seen.screen?.kind, message });

const noItem = (item: string, message: string): BotProblem => ({ kind: "NoItem", phase: "validation", item, message });

/** The slots of the open menu, or with none open the player's own inventory's occupied ones. */
const slotsOf = (seen: Observation): readonly Slot[] => (seen.slots.length > 0 ? seen.slots : (seen.inventory ?? []));

export const findSlots = async (kit: StepKit, name: string): Promise<Outcome<Slot[]>> => (await kit.observe()).map((seen) => slotsOf(seen).filter((slot) => slot.item?.name === name));

/**
 * The clicks that move `count` of the `size` stack in `from` onto `to`: a whole stack is picked up and placed; part of one is picked up as the half a right click takes, or whole when
 * more than half is moved, and placed one right click at a time, or with one left click when it is all of what was picked up. What is left on the cursor goes back to `from` after.
 */
const moveClicks = (from: SlotPlace, size: number, to: SlotPlace, count: number): [Click, ...Click[]] => {
	if (count >= size) return [left(from), left(to)];
	const half = Math.ceil(size / 2);
	const picked = count <= half ? half : size;

	return [count <= half ? right(from) : left(from), ...(count === picked ? [left(to)] : Array.from({ length: count }, () => right(to)))];
};

/** The clicks that lay `count` of each named cell's item into crafting slot `index`, from the player's own stacks: each stack is picked up whole, one right-clicked onto each cell, and the rest put back. */
const layClicks = (slots: readonly Slot[], cells: readonly { index: number; name: string }[], count: number): Click[] =>
	[...new Set(cells.map((cell) => cell.name))].flatMap((name) => {
		let owed = cells.filter((cell) => cell.name === name).flatMap((cell) => Array.from({ length: count }, () => cell.index));

		return slots
			.filter((slot) => own(slot) && slot.item?.name === name)
			.flatMap((source) => {
				const size = source.item?.count ?? 0;
				const laid = owed.slice(0, size);

				owed = owed.slice(laid.length);

				return laid.length === 0 ? [] : [left(source), ...laid.map((index) => right({ group: "crafting", index })), ...(size > laid.length ? [left(source)] : [])];
			});
	});

/** A run of menu inputs after its first was applied: each input in turn, a look at the frame that shows them that ends the run when a guard fires, and its result. */
const menuRun = (kit: StepKit, before: Observation, guards: Guards | undefined, first: Applied) => {
	let latest = first;
	let last = before;

	const send = async (sent: Promise<Outcome<Applied>>): Promise<Outcome<null>> =>
		(await sent).map((applied) => {
			latest = applied;

			return null;
		});

	const click = ({ target, button, shift }: Click): Promise<Outcome<null>> => send(kit.core.gui.click({ target, button, shift, screen: last.screen?.id ?? 0 }));

	return {
		last: (): Observation => last,
		key: (key: Key): Promise<Outcome<null>> => send(kit.core.interact({ key })),
		clicks: async (clicks: readonly Click[]): Promise<Outcome<null>> => {
			for (const each of clicks) {
				const sent = await click(each);

				if (sent.isErr()) return sent;
			}

			return Result.ok(null);
		},
		/** Observes, and answers the guard that fired since the last look; `opened` when the inputs since were to open or close a screen. */
		look: async (opened = false): Promise<Outcome<StepEnd | null>> =>
			(await kit.observe()).map((now) => {
				const fired = guardBetween(seenOf(last), seenOf(now), opened ? { ...guards, screen: false } : guards);

				last = now;

				return fired;
			}),
		/** The run's result once `endedBy` ended it. */
		end: (endedBy: StepEnd): InnerStep => ({ ...first, ended: latest.ended, after: kit.observe().then((now) => now.map((seen) => stepAfter(before, seen, endedBy))) }),
		/** The run's result once `failure` stopped it after its first input. */
		fail: (failure: PlumbingError): InnerStep => ({ ...first, ended: latest.ended, after: Promise.resolve(Result.err(failure)) }),
	};
};

type MenuRun = ReturnType<typeof menuRun>;

/** Runs `steps` in turn until one ends the run, then ends it: by the first plumbing error, the guard a look saw, or `done`. */
const runThrough = async (run: MenuRun, steps: readonly (() => Promise<Outcome<StepEnd | null>>)[]): Promise<InnerStep> => {
	for (const step of steps) {
		const stepped = await step();

		if (stepped.isErr()) return run.fail(stepped.error);

		if (stepped.value !== null) return run.end(stepped.value);
	}

	return run.end("done");
};

/** Starts a menu run from `before` with `first`, or answers why it could not start. */
const begin = async (kit: StepKit, before: Observation, guards: Guards | undefined, first: Promise<Outcome<Applied>>): Promise<Outcome<MenuRun>> =>
	(await first).map((applied) => menuRun(kit, before, guards, applied));

/** `before`, the open menu's frame, with no stack on the cursor, or why a click run cannot start from it. */
const menuOf = (before: Observation): Result<Observation, BotProblem> => {
	if (!MENU_SCREENS.includes(before.screen?.kind ?? "other")) return Result.err(wrongScreen(before, "no inventory, container or crafting screen is open"));

	return before.carried === undefined ? Result.ok(before) : Result.err(badArgument("carried", "the cursor holds a stack; place it first"));
};

const slotAt = (seen: Observation, place: SlotPlace): Slot | undefined => seen.slots.find((slot) => same(slot, place));

export const moveItem = async (kit: StepKit, { from, to, count, guards, signal }: { from: SlotPlace; to: SlotPlace; count?: number } & StepControl): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const menu = menuOf(observed.value);

	if (menu.isErr()) return menu;
	const before = menu.value;
	const stack = slotAt(before, from)?.item;
	const there = slotAt(before, to);

	if (stack === undefined) return Result.err(badArgument("from", "the slot is empty or not on this screen"));

	if (there === undefined || same(from, to) || to.group === "result") return Result.err(badArgument("to", "the slot is not another slot of this screen that takes a stack"));
	const moving = count ?? stack.count;

	if (!Number.isSafeInteger(moving) || moving < 1 || moving > stack.count) return Result.err(badArgument("count", `count is a whole number from 1 to the stack's ${stack.count}`));

	if (moving < stack.count && there.item !== undefined && there.item.name !== stack.name) return Result.err(badArgument("to", "part of a stack goes only onto an empty slot or one of the same item"));
	const [first, ...rest] = moveClicks(from, stack.count, to, moving);
	const run = await begin(kit, before, guards, kit.core.gui.click({ ...first, screen: before.screen?.id ?? 0 }));

	if (run.isErr()) return Result.err(run.error);
	const { clicks, look, last } = run.value;

	return Result.ok(await runThrough(run.value, [() => clicks(rest), () => look(), async () => (last().carried === undefined ? Result.ok(null) : clicks([left(from)]))]));
};

export const quickMove = async (kit: StepKit, slot: SlotPlace, { guards, signal }: StepControl = {}): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const menu = menuOf(observed.value);

	if (menu.isErr()) return menu;

	if (slotAt(menu.value, slot)?.item === undefined) return Result.err(badArgument("slot", "the slot is empty or not on this screen"));
	const run = await begin(kit, menu.value, guards, kit.core.gui.click({ ...shifted(slot), screen: menu.value.screen?.id ?? 0 }));

	return run.map((started) => started.end("done"));
};

export const equip = async (kit: StepKit, name: string, { guards, signal }: StepControl = {}): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;
	const hotbar = before.hotbar;

	if (before.screen?.kind !== "game" || hotbar === undefined) return Result.err(wrongScreen(before, "equip works from the game screen with the hotbar drawn"));
	const holding = (index: number): boolean => hotbar.slots[index]?.name === name;
	const inHotbar = holding(hotbar.selected) ? hotbar.selected : hotbar.slots.findIndex((_, index) => holding(index));

	if (inHotbar >= 0) return (await begin(kit, before, guards, kit.core.interact({ key: HOTBAR_KEYS[inHotbar] ?? "hotbar-1" }))).map((run) => run.end("done"));
	const source = (before.inventory ?? []).find((slot) => slot.group === "inventory" && slot.item?.name === name);

	if (source === undefined) return Result.err(noItem(name, `no ${name} in the inventory`));
	const empty = hotbar.slots.indexOf(null);
	const target = { group: "hotbar", index: empty >= 0 ? empty : hotbar.selected } as const;
	const run = await begin(kit, before, guards, kit.core.interact({ key: "inventory" }));

	if (run.isErr()) return Result.err(run.error);
	const { clicks, key, look, last } = run.value;

	return Result.ok(
		await runThrough(run.value, [
			() => look(true),
			() => clicks([left(source), left(target)]),
			() => look(),
			async () => (last().carried === undefined ? Result.ok(null) : clicks([left(source)])),
			() => key("close-screen"),
			() => look(true),
			() => key(HOTBAR_KEYS[target.index] ?? "hotbar-1"),
		]),
	);
};

/** The named cells of `grid` laid on a grid `size` wide, row by row, or why the pattern is not one. */
const cellsOf = (grid: CraftGrid, size: number): Result<{ index: number; name: string }[], BotProblem> => {
	const fits = grid.length >= 1 && grid.length <= 3 && grid.every((row) => row.length >= 1 && row.length <= 3);

	if (!fits) return Result.err(badArgument("grid", "a pattern is 1 to 3 rows of 1 to 3 cells"));
	const cells = grid.flatMap((row, r) => row.flatMap((name, c) => (name === null ? [] : [{ index: r * size + c, name }])));

	return cells.length === 0 ? Result.err(badArgument("grid", "the pattern names no item")) : Result.ok(cells);
};

/** What `craft` lays from `before`: the pattern's cells, the player's own stacks and whether it opens the inventory for them; or why it is refused. */
const craftPlan = (before: Observation, grid: CraftGrid, count: number): Result<{ cells: { index: number; name: string }[]; stacks: Slot[]; opens: boolean }, BotProblem> => {
	const kind = before.screen?.kind;
	const size = kind === "crafting" ? 3 : 2;

	if (kind !== "game" && kind !== "inventory" && kind !== "crafting") return Result.err(wrongScreen(before, "craft works from the game screen, the inventory or a crafting table"));

	if (grid.length > size || grid.some((row) => row.length > size))
		return Result.err(
			wrongScreen(
				before,
				`a pattern wider or taller than 2 needs an open crafting table, and the ${kind} screen is open: face a crafting table in reach and core.interact({ click: "use" }) to open it, or place one first, then call craft again`,
			),
		);
	const cells = cellsOf(grid, size);

	if (cells.isErr()) return cells;

	if (!Number.isSafeInteger(count) || count < 1) return Result.err(badArgument("count", "count is a positive whole number"));
	const stacks = (before.inventory ?? []).filter(own);

	for (const name of new Set(cells.value.map((cell) => cell.name))) {
		const needed = cells.value.filter((cell) => cell.name === name).length * count;
		const held = stacks.reduce((sum, slot) => sum + (slot.item?.name === name ? slot.item.count : 0), 0);

		if (held < needed) return Result.err(noItem(name, `the pattern needs ${needed} ${name} and the inventory has ${held}`));
	}

	const opens = kind === "game";

	if (!opens) {
		const menu = menuOf(before);

		if (menu.isErr()) return menu;

		if (before.slots.some((slot) => slot.group === "crafting" && slot.item !== undefined)) return Result.err(badArgument("grid", "the crafting grid is not empty"));
	}

	return Result.ok({ cells: cells.value, stacks, opens });
};

export const craft = async (kit: StepKit, { grid, count = 1, guards, signal }: { grid: CraftGrid; count?: number } & StepControl): Promise<Stepped> => {
	if (signal?.aborted === true) return Result.err(aborted());
	const observed = await kit.observe();

	if (observed.isErr()) return Result.err(observed.error);
	const before = observed.value;
	const plan = craftPlan(before, grid, count);

	if (plan.isErr()) return Result.err(plan.error);
	const { cells, stacks, opens } = plan.value;
	const lay = layClicks(stacks, cells, count);
	const [firstClick] = lay;

	if (firstClick === undefined) return Result.err(badArgument("grid", "the pattern names no item"));
	const run = await begin(kit, before, guards, opens ? kit.core.interact({ key: "inventory" }) : kit.core.gui.click({ ...firstClick, screen: before.screen?.id ?? 0 }));

	if (run.isErr()) return Result.err(run.error);
	const { clicks, key, look, last } = run.value;
	const result = { group: "result", index: 0 } as const;
	const occupied = (): Click[] => last().slots.flatMap((slot) => (slot.group === "crafting" && slot.item !== undefined ? [shifted(slot)] : []));
	const close = async (): Promise<Outcome<null>> => (opens ? key("close-screen") : Result.ok(null));

	/** Looks until a frame shows a result, as the game's server fills the result slot only once it has the grid, or `RESULT_WAIT_MS` pass. */
	const resultShown = async (): Promise<Outcome<StepEnd | null>> => {
		const until = performance.now() + RESULT_WAIT_MS;

		while (slotAt(last(), result)?.item === undefined && performance.now() < until) {
			await new Promise((done) => setTimeout(done, 100));
			const fired = await look();

			if (fired.isErr() || fired.value !== null) return fired;
		}

		return Result.ok(null);
	};

	return Result.ok(
		await runThrough(run.value, [
			...(opens ? [() => look(true)] : []),
			() => clicks(opens ? lay : lay.slice(1)),
			() => look(),
			() => resultShown(),
			async () => {
				if (slotAt(last(), result)?.item !== undefined) return clicks([shifted(result)]);
				const returned = await clicks(occupied());

				return returned.isErr() ? returned : (await close()).map(() => "no-result" as const);
			},
			close,
		]),
	);
};
