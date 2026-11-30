import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { After, Mcsdk, Slot } from "../../mcsdk/src/public.ts";
import type { BotOutcome, SlotPlace, StepResult } from "../../mcsdk/src/public-bot.ts";
import { World } from "./sim/world.ts";
import { type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

const stack = (name: string, count: number) => ({ name, count });

/** A hotbar stack as the state draws it, with no durability bar. */
const hotbarStack = stack;

/** How many of each item the slots hold. */
const held = (slots: readonly Slot[] | undefined): Record<string, number> =>
	Object.fromEntries(
		Map.groupBy(slots ?? [], (slot) => slot.item?.name ?? "")
			.entries()
			.map(([name, each]) => [name, each.reduce((sum, slot) => sum + (slot.item?.count ?? 0), 0)]),
	);

describe("bot menu steps against the game simulator", () => {
	let run: SimRun;
	let sdk: Mcsdk;

	/** The world at rest in the game screen, healthy and fed, far from the tree, with nothing in the inventory, after `setup`. */
	const fresh = async (setup: (world: World) => void = () => undefined): Promise<void> => {
		const { world } = run;

		world.screen = "game";
		Object.assign(world, { health: 20, air: null, hunger: 20, selected: 0, boxedIn: false, target: "tree", distance: 12 });
		world.items.clear();
		setup(world);
		await Bun.sleep(150);
	};

	beforeAll(async () => {
		run = await simRun(new World([], { autoRespawnMs: null }), { crosshair: "world", reads: ["crosshair"] });
		sdk = await run.control();
	});

	afterAll(async () => {
		await run.stop();
	});

	test("equip selects a hotbar slot holding the item, or moves it there from the inventory with clicks and closes it; a missing item is NoItem", async () => {
		await fresh((world) => {
			world.items.set("hotbar:3", stack("bread", 2));
		});
		const selected = await afterOf(await sdk.bot.equip("bread"));

		expect([selected.endedBy, selected.changed.selected]).toEqual(["done", { from: 0, to: 3 }]);
		await fresh((world) => {
			world.items.set("hotbar:0", stack("oak_log", 1));
			world.items.set("inventory:5", stack("bread", 2));
		});
		const moved = await afterOf(await sdk.bot.equip("bread"));

		expect(moved.endedBy).toBe("done");
		expect(moved.state.screen?.kind).toBe("game");
		expect(moved.state.hotbar?.selected).toBe(1);
		expect(moved.state.hotbar?.slots[1]).toEqual(hotbarStack("bread", 2));
		expect(moved.changed.inventory).toEqual([
			{ group: "hotbar", index: 1, to: stack("bread", 2) },
			{ group: "inventory", index: 5, from: stack("bread", 2) },
		]);
		expect(await sdk.bot.equip("apple")).toMatchObject({ status: "error", error: { kind: "NoItem", item: "apple" } });
	}, 20_000);

	test("craft lays a 2x2 pattern in the inventory's grid from the game screen and takes the result: logs to planks, planks to a table", async () => {
		await fresh((world) => {
			world.items.set("hotbar:0", stack("oak_log", 3));
		});
		const planks = await afterOf(await sdk.bot.craft({ grid: [["oak_log"]], count: 2 }));

		expect(planks.endedBy).toBe("done");
		expect(planks.state.screen?.kind).toBe("game");
		expect(planks.state.inventory).toEqual([
			{ group: "hotbar", index: 0, item: stack("oak_log", 1) },
			{ group: "hotbar", index: 1, item: stack("oak_planks", 8) },
		]);

		const table = await afterOf(
			await sdk.bot.craft({
				grid: [
					["oak_planks", "oak_planks"],
					["oak_planks", "oak_planks"],
				],
			}),
		);

		expect(table.changed.inventory).toEqual([
			{ group: "hotbar", index: 1, from: stack("oak_planks", 8), to: stack("oak_planks", 4) },
			{ group: "hotbar", index: 2, to: stack("crafting_table", 1) },
		]);
	}, 20_000);

	test("craft lays a 3x3 pattern at an open crafting table and leaves it open; a 3x3 pattern without one is WrongScreen; a grid that makes nothing gives its stacks back", async () => {
		const pickaxe = [
			["oak_planks", "oak_planks", "oak_planks"],
			[null, "stick", null],
			[null, "stick", null],
		];

		await fresh((world) => {
			world.items.set("hotbar:0", stack("oak_planks", 5));
			world.items.set("inventory:7", stack("stick", 2));
		});
		expect(await sdk.bot.craft({ grid: pickaxe })).toMatchObject({
			status: "error",
			error: {
				kind: "WrongScreen",
				screen: "game",
				message: expect.stringContaining('needs an open crafting table, and the game screen is open: face a crafting table in reach and core.interact({ click: "use" }) to open it'),
			},
		});
		run.world.screen = "crafting";
		await Bun.sleep(150);
		const crafted = await afterOf(await sdk.bot.craft({ grid: pickaxe }));

		expect(crafted.endedBy).toBe("done");
		expect(crafted.state.screen?.kind).toBe("crafting");
		expect(crafted.state.inventory).toEqual([
			{ group: "hotbar", index: 0, item: stack("oak_planks", 2) },
			{ group: "hotbar", index: 1, item: stack("wooden_pickaxe", 1) },
		]);
		const nothing = await afterOf(await sdk.bot.craft({ grid: [["oak_planks", "wooden_pickaxe"]] }));

		expect(nothing.endedBy).toBe("no-result");
		expect(held(nothing.state.inventory)).toEqual(held(crafted.state.inventory));
		expect(await sdk.bot.craft({ grid: [["stick"]] })).toMatchObject({ status: "error", error: { kind: "NoItem", item: "stick" } });
	}, 20_000);

	test("property: moveItem moves the count asked from one slot to another, merging or swapping a whole stack; quickMove empties the slot; no item is lost", async () => {
		const places: SlotPlace[] = [
			{ group: "hotbar", index: 0 },
			{ group: "hotbar", index: 4 },
			{ group: "inventory", index: 2 },
			{ group: "inventory", index: 20 },
			{ group: "crafting", index: 1 },
		];

		await hegel.testAsync(
			async (tc) => {
				const from = tc.draw(gs.sampledFrom(places));
				const to = tc.draw(gs.sampledFrom(places.filter((place) => place !== from)));
				const size = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }));
				const there = tc.draw(gs.sampledFrom(["empty", "same", "other"] as const));
				const theirs = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }));
				const count = there === "other" ? size : tc.draw(gs.integers({ minValue: 1, maxValue: size }));
				const quick = tc.draw(gs.booleans());
				const name = (place: SlotPlace) => `${place.group}:${place.index}`;
				const toStack = there === "empty" ? null : stack(there === "same" ? "oak_planks" : "stick", theirs);

				await fresh();
				run.world.screen = "inventory";

				const setUp = (place: SlotPlace, held: { name: string; count: number } | null) => {
					if (place.group === "crafting") run.world.grid[place.index] = held;
					else if (held !== null) run.world.items.set(name(place), held);
				};

				setUp(from, stack("oak_planks", size));
				setUp(to, toStack);
				await Bun.sleep(150);
				const stackAt = (place: SlotPlace) => (place.group === "crafting" ? (run.world.grid[place.index] ?? null) : (run.world.items.get(name(place)) ?? null));
				const total = (): number => [...run.world.items.values(), ...run.world.grid].reduce((sum, held) => sum + (held?.count ?? 0), 0);
				const before = total();

				if (quick) {
					expect((await afterOf(await sdk.bot.quickMove(from))).endedBy).toBe("done");
					expect(stackAt(from)).toBeNull();
				} else {
					expect((await afterOf(await sdk.bot.moveItem({ from, to, count }))).endedBy).toBe("done");
					const rest = size - count;

					if (there === "other") expect([stackAt(from), stackAt(to)]).toEqual([toStack, stack("oak_planks", size)]);
					else expect([stackAt(from), stackAt(to)]).toEqual([rest === 0 ? null : stack("oak_planks", rest), stack("oak_planks", count + (toStack?.count ?? 0))]);
				}

				expect([total(), run.world.carried]).toEqual([before, null]);
			},
			{ testCases: 12 },
		);
		await fresh();
	}, 120_000);

	test("findSlots finds an item in the inventory with no menu open, and in the open menu's slots", async () => {
		await fresh((world) => {
			world.items.set("inventory:3", stack("stick", 4));
		});
		expect((await sdk.bot.findSlots("stick")).unwrap()).toEqual([{ group: "inventory", index: 3, item: stack("stick", 4) }]);
		run.world.screen = "inventory";
		await Bun.sleep(150);
		expect((await sdk.bot.findSlots("stick")).unwrap()).toEqual([{ group: "inventory", index: 3, item: stack("stick", 4) }]);
		await fresh();
	});
});
