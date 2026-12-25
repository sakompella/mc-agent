import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Crosshair, FAILURE_CODES, type After, type Mcsdk } from "../../mcsdk/src/public.ts";
import type { BotOutcome, Guard, StepResult } from "../../mcsdk/src/public-bot.ts";
import { World } from "./sim/world.ts";
import { MCSDK_DIR, type SimRun, simRun } from "./support.ts";

const afterOf = async <A extends After>(stepped: BotOutcome<StepResult<A>>): Promise<A> => (await stepped.unwrap("the step").after).unwrap("its after");

const stack = (name: string, count: number) => ({ name, count });

describe("bot steps against the game simulator", () => {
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

	test("hold keeps a button down until its condition holds, then lets go: a log comes into the hotbar", async () => {
		await fresh((world) => {
			world.distance = 1;
		});
		const stepped = await sdk.bot.hold("attack", { until: ({ changed }) => (changed.hotbar ?? []).some((count) => count.to > count.from), maxMs: 5000 });
		const after = await afterOf(stepped);

		expect(after.endedBy).toBe("until");
		expect(after.changed.hotbar).toEqual([{ slot: 0, item: "oak_log", from: 0, to: 1 }]);
		expect(run.sim.heldKeys).toEqual([]);
	}, 15_000);

	test("hold runs to maxMs without a condition, chaining core holds past the longest one may be", async () => {
		await fresh();
		const holds = run.sim.holds.length;
		const start = performance.now();
		const after = await afterOf(await sdk.bot.hold("use", { maxMs: 10_400 }));
		const chained = run.sim.holds.slice(holds);

		expect(after.endedBy).toBe("limit");
		expect(performance.now() - start).toBeGreaterThan(10_300);
		expect(chained.length).toBeGreaterThan(1);
		expect(chained.slice(1).every((hold, i) => hold.from - (chained[i]?.to ?? Number.NaN) <= 60)).toBe(true);
	}, 20_000);

	test("hold runs to maxMs as one core hold when one may last that long: no tail is sent after the broker's early answer", async () => {
		await fresh();
		const holds = run.sim.holds.length;
		const stepped = await sdk.bot.hold("attack", { maxMs: 1000 });
		const after = await afterOf(stepped);

		expect(after.endedBy).toBe("limit");
		expect(stepped.unwrap("the step").ended).toBe("duration");
		expect(new Set(run.sim.holds.slice(holds).map((hold) => hold.commandId.replace(/\.\d+$/, ""))).size).toBe(1);
	}, 15_000);

	test("mine holds attack until the crosshair leaves the log and reports the log in the inventory; with nothing in reach it sends nothing", async () => {
		await fresh((world) => {
			world.distance = 1;
		});
		const after = await afterOf(await sdk.bot.mine());

		expect(after.endedBy).toBe("until");
		expect(after.changed.crosshair).toEqual({ from: { kind: "target", name: "oak_log", blocks: 1, inReach: true }, to: { kind: "nothing" } });
		expect(after.changed.inventory).toEqual([{ group: "hotbar", index: 0, to: stack("oak_log", 1) }]);
		const applied = run.sim.applied.length;

		expect(await sdk.bot.mine()).toMatchObject({ status: "error", error: { kind: "NoTarget" } });
		expect(run.sim.applied.length).toBe(applied);
	}, 15_000);

	test("mine ends at the first break although the block behind has the same name: the crosshair's distance grows, and after says a block broke", async () => {
		await fresh((world) => {
			world.distance = 1;
		});
		setTimeout(() => void (run.world.crosshairBlocks = 2), 300);
		const start = performance.now();
		const after = await afterOf(await sdk.bot.mine({ pickupMs: 0 }));

		run.world.crosshairBlocks = 1;
		expect(performance.now() - start).toBeLessThan(1200);
		expect(after.endedBy).toBe("until");
		expect(after.broke).toBe(true);
		expect(after.changed.crosshair).toEqual({ from: { kind: "target", name: "oak_log", blocks: 1, inReach: true }, to: { kind: "target", name: "oak_log", blocks: 2, inReach: true } });
	}, 15_000);

	test("no observation, not even one a raw request answers with, shows the count that tells mine two like blocks apart", async () => {
		await fresh((world) => {
			world.distance = 1;
			world.targetChanges = 7;
		});
		const target: Crosshair = { kind: "target", name: "oak_log", blocks: 1, inReach: true };

		expect((await sdk.core.observe({ reads: ["crosshair"] })).unwrap("observe").crosshair).toEqual(target);
		expect((await sdk.core.send({ kind: "observe", reads: ["crosshair"] })).unwrap("send").crosshair).toEqual(target);
		expect(JSON.stringify((await sdk.core.state()).unwrap("state"))).not.toContain("targetChanges");
		run.world.targetChanges = undefined;
	});

	test("mine waits pickupMs for a drop that does not come, none when it is 0, and says so with a bad pickupMs", async () => {
		const mineUntilGone = async (pickupMs: number): Promise<number> => {
			await fresh((world) => {
				world.distance = 1;
			});
			setTimeout(() => void (run.world.target = "none"), 300);
			const start = performance.now();
			const after = await afterOf(await sdk.bot.mine({ pickupMs }));

			expect(after.endedBy).toBe("until");
			expect(after.changed.inventory).toEqual([]);
			expect(after.dropped).toEqual([]);

			return performance.now() - start;
		};

		expect(await mineUntilGone(0)).toBeLessThan(1100);
		expect(await mineUntilGone(1500)).toBeGreaterThan(1700);
		expect(await sdk.bot.mine({ pickupMs: -1 })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "pickupMs" } });
	}, 20_000);

	test("a held step's looks while it walks read the frame without its image: only the observations before and after it carry one", async () => {
		await fresh();
		run.sim.pixelsAsked.splice(0);
		await afterOf(await sdk.bot.walk({ forward: 1, maxMs: 1000 }));
		const asked = run.sim.pixelsAsked.splice(0);

		expect(asked.filter((pixels) => !pixels).length).toBeGreaterThan(5);
		expect(asked.filter((pixels) => pixels).length).toBeLessThanOrEqual(4);
	}, 15_000);

	test("walk takes forward and strafe as 0 unless given", async () => {
		await fresh();
		const walked = await afterOf(await sdk.bot.walk({ forward: 1, maxMs: 600 }));

		expect(walked.endedBy).toBe("limit");
		expect(walked.moved?.dz).toBeGreaterThan(1);
		await fresh();
		const still = await afterOf(await sdk.bot.walk({ maxMs: 300 }));

		expect(still.endedBy).toBe("limit");
		expect(Object.keys(still)).not.toContain("blocked");
	}, 20_000);

	test("a wrong call of a step is refused, sends nothing, and says how the call is written", async () => {
		await fresh();
		const applied = run.sim.applied.length;
		const named = (field: string, message: string) => ({ error: { field, message: expect.stringContaining(message) } });

		// The calls below are wrong on purpose, so the SDK's types refuse each.
		// @ts-expect-error positional arguments
		const positional = await sdk.bot.walk(1, 500);
		// @ts-expect-error no maxMs
		const noMaxMs = await sdk.bot.walk({ forward: 1 });
		// @ts-expect-error a field walk does not have
		const unknown = await sdk.bot.walk({ forward: 1, maxMs: 500, durationMs: 500 });
		// @ts-expect-error no argument
		const nothing = await sdk.bot.walk();
		// @ts-expect-error no options
		const noOptions = await sdk.bot.hold("attack");
		// @ts-expect-error not a button
		const notButton = await sdk.bot.hold("dig", { maxMs: 100 });
		// @ts-expect-error a number for the options
		const number = await sdk.bot.mine(3000);
		// @ts-expect-error a field mine does not have
		const timeout = await sdk.bot.mine({ timeout: 3000 });
		// @ts-expect-error an object for the name
		const eatObject = await sdk.bot.eat({ name: "bread" });
		// @ts-expect-error a field equip does not have
		const equipMax = await sdk.bot.equip("bread", { maxMs: 3 });
		// @ts-expect-error a grid instead of an object
		const craftGrid = await sdk.bot.craft([["oak_log"]]);
		// @ts-expect-error a number for the slot
		const quick = await sdk.bot.quickMove(5);
		// @ts-expect-error no name
		const find = await sdk.bot.findSlots();

		for (const answered of [positional, noMaxMs, unknown, nothing, noOptions, notButton, number, timeout, eatObject, equipMax, craftGrid, quick, find])
			expect(answered).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		expect(positional).toMatchObject(named("arguments", "bot.walk({ forward?"));
		expect(noMaxMs).toMatchObject(named("maxMs", "'maxMs' is required"));
		expect(unknown).toMatchObject(named("durationMs", "unknown field 'durationMs'"));
		expect(nothing).toMatchObject(named("arguments", "it takes one argument, not 0"));
		expect(noOptions).toMatchObject(named("arguments", "bot.hold(action, { until?, maxMs: number"));
		expect(notButton).toMatchObject(named("action", "bot.hold("));
		expect(number).toMatchObject(named("options", "bot.mine({ maxMs?"));
		expect(timeout).toMatchObject(named("timeout", "unknown field 'timeout'"));
		expect(eatObject).toMatchObject(named("name", "bot.eat(name"));
		expect(equipMax).toMatchObject(named("maxMs", "bot.equip(name"));
		expect(craftGrid).toMatchObject(named("args", "bot.craft({ grid"));
		expect(quick).toMatchObject(named("slot", "bot.quickMove("));
		expect(find).toMatchObject(named("name", "bot.findSlots(name)"));
		expect(run.sim.applied.length).toBe(applied);
	}, 20_000);

	test("an after has the fields of its family and no others: a walk's `moved` and `endedBy`, a look's neither; its changed holds its lists and nothing else while nothing changed", async () => {
		await fresh();
		const after = await afterOf(await sdk.bot.walk({ forward: 1, maxMs: 300 }));

		expect(Object.keys(after).toSorted()).toEqual(["changed", "endedBy", "frame", "moved", "state"]);
		expect(Object.keys(after.changed).toSorted()).toEqual(["durability", "hotbar", "inventory", "slots"]);
		expect(after.changed).toEqual({ hotbar: [], inventory: [], slots: [], durability: [] });
		const looked = (await (await sdk.bot.look({ yaw: 1, pitch: 0 })).unwrap("look").after).unwrap("its after");

		expect(Object.keys(looked).toSorted()).toEqual(["changed", "frame", "state"]);
	}, 20_000);

	test("each step call leaves one bot trace line: its endedBy once its after settled, or its refusal", async () => {
		await fresh((world) => {
			world.distance = 1;
		});
		const botLines = () => run.lines().filter((line) => line.name.startsWith("bot."));
		const seen = botLines().length;

		await afterOf(await sdk.bot.mine());
		expect(await sdk.bot.mine()).toMatchObject({ status: "error" });
		expect(await sdk.bot.equip("Nothing Like It")).toMatchObject({ status: "error" });

		expect(
			botLines()
				.slice(seen)
				.map((line) => [line.kind, line.name, line.attrs.endedBy ?? line.attrs.refused]),
		).toEqual([
			["log", "bot.mine", "until"],
			["log", "bot.mine", "NoTarget"],
			["log", "bot.equip", "NoItem"],
		]);
	}, 15_000);

	test("the mine.ts example prints what ended the step, what changed and the state", async () => {
		await fresh((world) => {
			world.distance = 1;
		});
		const dir = mkdtempSync(join(tmpdir(), "mine-example-"));

		mkdirSync(join(dir, "node_modules"));
		symlinkSync(MCSDK_DIR, join(dir, "node_modules", "mcsdk"));
		copyFileSync(join(import.meta.dir, "..", "code-template", "mine.ts"), join(dir, "mine.ts"));
		const ran = Bun.spawn([process.execPath, "run", "mine.ts"], { cwd: dir, env: { ...process.env, MCSDK_BROKER: run.layout.socket }, stdout: "pipe", stderr: "pipe" });
		const [out, err] = await Promise.all([new Response(ran.stdout).text(), new Response(ran.stderr).text()]);

		expect([await ran.exited, err]).toEqual([0, ""]);
		expect(out).toMatch(/^applied \S+, ended \w+\nendedBy until\nchanged \{.*"inventory":\[.*oak_log.*\nstate \{"hud":\{"health":20/);
		await sdk.core.takeControl();
	}, 20_000);

	test("walk ends blocked when the feet keep their place, at a condition, or at maxMs with how far it went", async () => {
		await fresh((world) => {
			world.boxedIn = true;
		});
		const blocked = await afterOf(await sdk.bot.walk({ forward: 1, strafe: 0, maxMs: 5000 }));

		expect(blocked.endedBy).toBe("blocked");
		await fresh();
		const startZ = (await sdk.core.observe()).unwrap().inBlock?.z;
		const until = await afterOf(await sdk.bot.walk({ forward: 1, strafe: 0, maxMs: 5000, until: ({ state }) => state.inBlock !== undefined && state.inBlock.z !== startZ }));

		expect(until.endedBy).toBe("until");
		await fresh();
		const limit = await afterOf(await sdk.bot.walk({ forward: 1, strafe: 0, maxMs: 600 }));

		expect(limit.endedBy).toBe("limit");
		expect(limit.moved?.dz).toBeGreaterThan(1);
	}, 20_000);

	test("property: a guard that fires mid-hold ends it and after names it; with the guards off the hold runs to maxMs", async () => {
		const fires: Record<Exclude<Guard, "water" | "lava" | "drop">, (world: World) => void> = {
			damage: (world) => {
				world.health -= 3;
			},
			air: (world) => {
				world.air = 8;
			},
			screen: (world) => {
				world.screen = "inventory";
			},
			death: (world) => {
				world.screen = "death";
			},
		};

		await hegel.testAsync(
			async (tc) => {
				const guard = tc.draw(gs.sampledFrom(["damage", "air", "screen", "death"] as const));
				const off = tc.draw(gs.booleans());
				const delayMs = tc.draw(gs.integers({ minValue: 150, maxValue: 500 }));

				await fresh();
				const stepped = sdk.bot.hold("use", { maxMs: 1500, guards: { damage: !off, air: !off, screen: !off, death: !off } });

				await Bun.sleep(delayMs);
				fires[guard](run.world);
				const after = await afterOf(await stepped);

				expect(after.endedBy).toBe(off ? "limit" : guard);
			},
			{ testCases: 8 },
		);
		await fresh();
	}, 90_000);

	test("a step that damage ends names the hits the client reported, and a step that something else ends names none", async () => {
		await fresh();
		const hit = { cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "left" } } as const;
		const stepped = sdk.bot.walk({ forward: 1, maxMs: 3000 });

		await Bun.sleep(300);
		run.world.health -= 3;
		run.sim.modEvents.happen({ kind: "hurt", ...hit });
		const hurt = await afterOf(await stepped);

		expect(hurt).toMatchObject({ endedBy: "damage", hurt: [hit] });
		await fresh();
		const limit = await afterOf(await sdk.bot.walk({ forward: 1, maxMs: 300 }));

		expect(Object.keys(limit)).not.toContain("hurt");
	}, 20_000);

	test("a damage that no hit explains ends the step with no hits", async () => {
		await fresh();
		const stepped = sdk.bot.hold("use", { maxMs: 3000 });

		await Bun.sleep(300);
		run.world.health -= 1;
		const after = await afterOf(await stepped);

		expect(after).toMatchObject({ endedBy: "damage", hurt: [] });
	}, 20_000);

	test("every error of a bot call has a code of the closed set and a hint, whether the call was refused, failed or its after did", async () => {
		await fresh();

		const refused = [
			[await sdk.bot.mine(), "not_found"],
			[await sdk.bot.mine({ pickupMs: -1 }), "bad_argument"],
			[await sdk.bot.equip("apple"), "missing_item"],
			[await sdk.bot.craft({ grid: [["stick"]] }), "missing_item"],
		] as const;

		for (const [outcome, code] of refused) {
			expect(outcome.isErr()).toBe(true);
			expect(outcome.isErr() && outcome.error.code).toBe(code);
			expect(outcome.isErr() && outcome.error.hint.length > 0).toBe(true);
			expect(outcome.isErr() && FAILURE_CODES.includes(outcome.error.code)).toBe(true);
		}
	}, 20_000);

	test("msg sends the vanilla whisper command as chat, and a name or text that cannot be one is refused before anything is sent", async () => {
		await fresh();
		const sent = run.sim.chat.sent.length;

		expect((await sdk.bot.msg("Alex", "meet me at the tree")).isOk()).toBe(true);
		expect(run.sim.chat.sent.slice(sent).map((chat) => chat.text)).toEqual(["/msg Alex meet me at the tree"]);
		const refused = [await sdk.bot.msg("Al ex", "hi"), await sdk.bot.msg("Alex", "   "), await sdk.bot.msg("Alex", "x".repeat(300))];

		expect(refused.map((outcome) => outcome.isErr() && outcome.error.code)).toEqual(["bad_argument", "bad_argument", "bad_argument"]);
		expect(run.sim.chat.sent.length).toBe(sent + 1);
	}, 20_000);

	test("eat equips the food and holds use until hunger rises and a bite leaves the stack", async () => {
		await fresh((world) => {
			world.hunger = 10;
			world.items.set("inventory:0", stack("bread", 3));
		});
		const after = await afterOf(await sdk.bot.eat("bread"));

		expect(after.endedBy).toBe("until");
		expect(after.changed.hunger).toEqual({ from: 10, to: 15 });
		expect(after.changed.hotbar).toEqual([{ slot: 0, item: "bread", from: 3, to: 2 }]);
	}, 15_000);
});
