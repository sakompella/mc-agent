import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import type { AcceptedAction, ActionOutcome, ClickTarget, EventBody, MotorIntent } from "../src/bridge/domain.ts";
import { fence, instant, mintId, observationId } from "../src/bridge/ids.ts";
import { InputController } from "../src/bridge/input-controller.ts";
import { BridgePort } from "../src/bridge/bridge-port.ts";
import { parseModScreen } from "../src/bridge/mod-screen.ts";
import type { JsonValue } from "@earendil-works/chord";
import type { ControlSession, SubmitCommand } from "../src/bridge/port.ts";
import { command, FakeBridge, portOf, SESSION, opened } from "./fake-bridge.ts";

describe("BridgePort over the current bridge", () => {
	test("the fake bridge takes only a loopback port nobody else listens on, so no other program can answer for it", () => {
		const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not the bridge", { status: 404 }) });

		try {
			expect(() => new FakeBridge(other.port)).toThrow();
		} finally {
			void other.stop(true);
		}
	});

	test("without GET /screen the frames carry no screen", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(false);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame).toMatchObject({ ref: { seq: 7 }, screenId: null, ageMsAtFetch: 12, screen: null });
		bridge.screenId = 4;
		expect((await port.newestFrame()).unwrap("numbered frame")).toMatchObject({ screenId: 4 });
		bridge.frameStatus = 503;
		expect((await port.newestFrame()).unwrap("503")).toBeNull();
		bridge.stop();
	});

	test("a menu that opens between /frame and /screen is read again, so the frame carries the screen its id names", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		const inventory = { screen_id: 4, screen: "inventory", title: "Inventory", slots: [] };
		const chest = { screen_id: 5, screen: "container", title: "Chest", slots: [{ index: 0, name: "oak_log", count: 4 }] };

		bridge.screen = inventory;
		(await port.capabilities()).unwrap("caps");
		const screenReads = (): number => bridge.paths.filter((path) => path === "/screen").length;

		Object.defineProperty(bridge, "screen", { get: () => (screenReads() <= 2 ? inventory : chest) });
		bridge.screenId = 5;
		const frame = (await port.newestFrame(false)).unwrap("frame");

		expect(frame?.screenId).toBe(5);
		expect(frame?.screen?.kind).toBe("container");
		bridge.stop();
	});

	test("a frame whose body stalls past the timeout is an error of the port, whatever its status", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge, {}, 150);
		bridge.frameStalls = true;

		for (const status of [200, 429, 503]) {
			bridge.frameStatus = status;
			expect((await port.newestFrame()).isErr()).toBe(true);
		}

		bridge.stop();
	});

	test("a frame's camera is its X-Camera-Pitch and X-Camera-Yaw, and none when either is missing or out of range", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		const cases: [Record<string, string>, { pitch: number; yaw: number } | null][] = [
			[
				{ "X-Camera-Pitch": "-12.3", "X-Camera-Yaw": "90.0" },
				{ pitch: -12.3, yaw: 90 },
			],
			[
				{ "X-Camera-Pitch": "90.0", "X-Camera-Yaw": "-180.0" },
				{ pitch: 90, yaw: -180 },
			],
			[{}, null],
			[{ "X-Camera-Pitch": "0.0" }, null],
			[{ "X-Camera-Pitch": "0.0", "X-Camera-Yaw": "180.0" }, null],
			[{ "X-Camera-Pitch": "-90.1", "X-Camera-Yaw": "0.0" }, null],
			[{ "X-Camera-Pitch": "level", "X-Camera-Yaw": "0.0" }, null],
		];

		for (const [headers, camera] of cases) {
			bridge.frameHeaders = headers;
			expect((await port.newestFrame()).unwrap("frame")?.camera).toEqual(camera);
		}

		bridge.stop();
	});

	test("a frame's in-block position is its X-In-Block, and none when it is missing, short or a part is out of 0 to under 1", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		const cases: [Record<string, string>, { x: number; y: number; z: number } | null][] = [
			[{ "X-In-Block": "0.7,0.0,0.99" }, { x: 0.7, y: 0, z: 0.99 }],
			[{}, null],
			[{ "X-In-Block": "0.7,0.0" }, null],
			[{ "X-In-Block": "0.7,0.0,0.1,0.2" }, null],
			[{ "X-In-Block": "1.0,0.0,0.0" }, null],
			[{ "X-In-Block": "-0.1,0.0,0.0" }, null],
		];

		for (const [headers, inBlock] of cases) {
			bridge.frameHeaders = headers;
			expect((await port.newestFrame()).unwrap("frame")?.inBlock).toEqual(inBlock);
		}

		bridge.stop();
	});

	test("a run with the coordinates read asks the mod for the position, which is the frame's X-Position and none when missing or not three numbers; any other run asks for none and reads none", async () => {
		const bridge = new FakeBridge();
		const asking = portOf(bridge, { coordinates: true });

		const cases: [Record<string, string>, { x: number; y: number; z: number } | null][] = [
			[{ "X-Position": "-12.3,64.0,5.5" }, { x: -12.3, y: 64, z: 5.5 }],
			[{}, null],
			[{ "X-Position": "1,2" }, null],
			[{ "X-Position": "1,2,3,4" }, null],
			[{ "X-Position": "a,b,c" }, null],
		];

		for (const [headers, coordinates] of cases) {
			bridge.frameHeaders = headers;
			expect((await asking.newestFrame()).unwrap("frame")?.coordinates).toEqual(coordinates);
		}

		bridge.frameHeaders = { "X-Position": "1,2,3" };
		expect((await portOf(bridge).newestFrame()).unwrap("frame")?.coordinates).toBeNull();
		expect(bridge.framePositions).toEqual([...cases.map(() => "1"), null]);
		bridge.stop();
	});

	test("a frame request names a PNG level only when the run sets one, so without --png-level it is the request an older mod takes", async () => {
		const bridge = new FakeBridge();
		await portOf(bridge).newestFrame();
		await portOf(bridge, { pngLevel: 0 }).newestFrame();
		await portOf(bridge, { pngLevel: 9 }).newestFrame();
		expect(bridge.frameLevels).toEqual([null, "0", "9"]);
		bridge.stop();
	});

	test("a frame asked for without its pixels names format=none and no PNG level, and comes with its number and size but no image", async () => {
		const bridge = new FakeBridge();
		const frame = (await portOf(bridge, { pngLevel: 9 }).newestFrame(false)).unwrap("frame");
		expect(frame).toMatchObject({ ref: { seq: 7 }, png: null, size: { width: 640, height: 360 } });
		expect(bridge.frameFormats).toEqual(["none"]);
		expect(bridge.frameLevels).toEqual([null]);
		bridge.stop();
	});

	test("with GET /screen the mod's screen state comes with every frame, in the agent's closed shape", async () => {
		const bridge = new FakeBridge();
		bridge.screen = { screen: "inventory", title: "Inventory", slots: [{ index: 3, name: "oak_log", count: 4 }], x: 12 };
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(true);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame?.screen).toEqual({
			kind: "inventory",
			title: "Inventory",
			hud: null,
			hotbar: null,
			slots: [{ slot: 3, place: null, item: "oak_log", count: 4, tooltip: null }],
			carried: null,
			effects: null,
			inventory: null,
			sky: null,
			weather: null,
		});
		bridge.stop();
	});
});

describe("clicks over the current bridge", () => {
	/** A click chosen on the frame the fake serves, number 7. */
	const click = (port: BridgePort, control: ControlSession, at: ClickTarget = { x: 0.5, y: 0.5 }, button: "left" | "right" = "left", modifier: "none" | "shift" = "none"): SubmitCommand => ({
		...command(port, control, { kind: "click", at, button, modifier }, 2000),
		sourceFrame: { boot: port.boot, seq: 7 },
	});

	/** A port that has been served the frame the click is chosen on: the fake's frame, number 7. */
	async function seen(bridge: FakeBridge): Promise<{ port: BridgePort; control: ControlSession }> {
		const { port, control } = await opened(bridge);
		(await port.newestFrame()).unwrap("frame");

		return { port, control };
	}

	/** One bridge and port for every case: each new port starts a worker thread for its lease. */
	async function withClicks(check: (tc: hegel.TestCase, on: { bridge: FakeBridge; port: BridgePort; control: ControlSession; screen: number }) => Promise<void>): Promise<void> {
		const bridge = new FakeBridge();

		try {
			const { port, control } = await opened(bridge);

			await hegel.testAsync(async (tc) => {
				const screen = tc.draw(gs.integers({ minValue: 1, maxValue: 1_000_000 }));
				bridge.screenId = screen;
				(await port.newestFrame()).unwrap("frame");
				await check(tc, { bridge, port, control, screen });
			});
		} finally {
			bridge.stop();
		}
	}

	test("a click goes out with the point, the button, the shift and the screen number of the frame it was chosen on", () =>
		withClicks(async (tc, { bridge, port, control, screen }) => {
			const at = {
				x: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })),
				y: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })),
			};

			const button = tc.draw(gs.sampledFrom(["left", "right"] as const));
			const modifier = tc.draw(gs.sampledFrom(["none", "shift"] as const));
			const receipt = (await port.submit(click(port, control, at, button, modifier))).unwrap("submit");
			expect(receipt).toMatchObject({ result: "admitted" });
			expect(bridge.inputs.at(-1)).toEqual({ click: { ...at, button, shift: modifier === "shift", screen } });
		}));

	test("named slots reach the bridge unchanged with the frame's private screen identity", () =>
		withClicks(async (tc, { bridge, port, control, screen }) => {
			const at = { slot: tc.draw(gs.integers({ minValue: 0, maxValue: 999 })) };
			const button = tc.draw(gs.sampledFrom(["left", "right"] as const));
			const modifier = tc.draw(gs.sampledFrom(["none", "shift"] as const));
			expect((await port.submit(click(port, control, at, button, modifier))).unwrap("submit")).toMatchObject({ result: "admitted" });
			expect(bridge.inputs.at(-1)).toEqual({ click: { ...at, button, shift: modifier === "shift", screen } });
		}));

	test("a click chosen on a frame this port never saw the screen number of is refused unsupported and nothing is posted, whatever other frames said", async () => {
		const bridge = new FakeBridge();
		bridge.screenId = 4;
		const { port, control } = await seen(bridge);
		const other = { ...click(port, control), sourceFrame: { boot: port.boot, seq: 3 } };
		expect((await port.submit(other)).unwrap("unknown frame")).toMatchObject({ result: "rejected", reason: "unsupported" });
		expect(bridge.inputs.filter((b) => b.click !== undefined)).toHaveLength(0);
		bridge.stop();
	});

	test("a frame without X-Screen-Id, an older mod, gives a click nothing to name: it is refused unsupported and nothing is posted", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await seen(bridge);
		const posted = bridge.inputs.length;
		expect((await port.submit(click(port, control))).unwrap("click")).toMatchObject({ result: "rejected", reason: "unsupported" });
		expect(bridge.inputs).toHaveLength(posted);
		bridge.stop();
	});
});

describe("the input controller over BridgePort", () => {
	let n = 0;

	const action = (intent: MotorIntent, ms: number): AcceptedAction => ({
		id: mintId<"Action">("act", ++n),
		fence: fence(1),
		basedOn: observationId("o1"),
		validUntil: instant(systemClock.now() + ms),
		intent,
	});

	async function rig(bridge: FakeBridge) {
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("caps");
		const frame = (await port.newestFrame()).unwrap("frame");
		const events: EventBody[] = [];
		const input = new InputController({ port, clock: systemClock, session: SESSION, emit: async (body) => void events.push(body), frameRefOf: () => frame?.ref ?? null });
		(await input.start()).unwrap("start");

		const outcome = async (id: string): Promise<ActionOutcome | undefined> => {
			for (let i = 0; i < 100; i++) {
				const found = events.find((e) => e.kind === "action" && e.state.kind === "terminal" && e.state.id === id);

				if (found?.kind === "action" && found.state.kind === "terminal") return found.state.outcome;
				await Bun.sleep(20);
			}

			return undefined;
		};

		return { input, outcome, events };
	}

	test("a walk is sent as bounded leases and ends expired; nothing is held after it", async () => {
		const bridge = new FakeBridge();
		const { input, outcome } = await rig(bridge);
		const walk = action({ kind: "keys", keys: ["forward"] }, 500);
		await input.replace(walk);
		expect(await outcome(walk.id)).toEqual({ kind: "expired" });
		const holds = bridge.inputs.filter((b) => b.hold !== undefined);
		expect(holds.length).toBeGreaterThan(1);
		expect(holds.map((b) => b.measure === true)).toEqual(holds.map((_, i) => i === 0));
		// 251: the mod and local clocks each count whole milliseconds, so a sample can be one off.
		expect(holds.every((b) => b.hold_ms !== undefined && b.hold_ms <= 251)).toBe(true);
		bridge.stop();
	});

	test("a stop fences the mod's control session, which lets go of the keys", async () => {
		const bridge = new FakeBridge();
		const { input } = await rig(bridge);
		const walk = action({ kind: "keys", keys: ["forward"] }, 1000);
		await input.replace(walk);
		expect(bridge.held).toEqual(["forward"]);
		await input.stop(fence(2), "operator-stop");
		expect(bridge.paths).toContain("/control/stop");
		expect(bridge.held).toEqual([]);
		bridge.stop();
	});
});

describe("live pixels and the mod's screen", () => {
	test("empty slots from the open menu stay slots, with nothing in them", () => {
		const screen = parseModScreen({
			screen: "inventory",
			title: "Crafting",
			slots: [
				{ index: 9, name: "oak_log", count: 1 },
				{ index: 36, count: 0 },
			],
		}).unwrap("inventory");

		expect(screen.slots).toEqual([
			{ slot: 9, place: null, item: "oak_log", count: 1, tooltip: null },
			{ slot: 36, place: null, item: null, count: 0, tooltip: null },
		]);
	});

	test("the mod's player menu while crafting: every slot has its group and index there, and the carried stack comes along", () => {
		const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../../mod/src/test/resources/screen-inventory-crafting.json"), "utf8"));
		const screen = parseModScreen(fixture).unwrap("fixture");
		const at = (group: string, index: number) => screen.slots.find((s) => s.place?.group === group && s.place.index === index);

		expect(screen.slots).toHaveLength(46);
		expect(screen.slots.every((s) => s.place !== null)).toBe(true);
		expect(at("crafting", 0)).toMatchObject({ slot: 1, item: "oak_log", count: 1 });
		expect(at("result", 0)).toMatchObject({ slot: 0, item: "oak_planks", count: 4 });
		expect(at("hotbar", 8)).toMatchObject({ slot: 44, item: null });
		expect(screen.carried).toEqual({ item: "oak_log", count: 1 });
		expect(parseModScreen({ ...fixture, screen: "world", title: undefined, slots: undefined }).unwrap("world").carried).toBeNull();
	});

	test("the mod's screen keys map to the agent's: world is game, furnace a container, and an absent HUD is null", () => {
		expect(parseModScreen({ screen: "world", hud: { health: 18, hunger: 20 } }).unwrap("world")).toEqual({
			kind: "game",
			title: null,
			hud: { health: 18, hunger: 20, armor: 0, air: null, xpLevel: 0 },
			hotbar: null,
			slots: [],
			carried: null,
			effects: null,
			inventory: null,
			sky: null,
			weather: null,
		});
		expect(
			parseModScreen({
				screen: "world",
				effects: [{ name: "Speed", level: 2 }],
				inventory: [{ group: "armor", group_index: 3, name: "Iron Helmet", count: 1 }],
				sky: "dusk",
				weather: "rain",
			}).unwrap("world"),
		).toMatchObject({ effects: [{ name: "Speed", level: 2 }], inventory: [{ group: "armor", index: 3, item: { name: "Iron Helmet", count: 1 } }], sky: "dusk", weather: "rain" });
		expect(parseModScreen({ screen: "furnace", title: "furnace" }).unwrap("furnace")).toMatchObject({ kind: "container", hud: null });
		expect(parseModScreen({ screen: "pause" }).unwrap("pause").kind).toBe("menu");
		expect(parseModScreen({ screen: "world", hud: { health: 12, armor: 5 } }).unwrap("riding").hud).toEqual({ health: 12, hunger: null, armor: 5, air: null, xpLevel: 0 });
		expect(parseModScreen({ screen: "world", hud: { experience_level: 3 } }).unwrap("creative").hud).toBeNull();
		expect(parseModScreen({ screen: "world", hud: { health: 99, hunger: 20 } }).isErr()).toBe(true);
		expect(parseModScreen({ kind: "game" }).isErr()).toBe(true);
	});

	test("the mod's hotbar comes through with its nine stacks, durability only where the bar is drawn, and only where the hotbar is drawn", () => {
		const slots: JsonValue[] = [{ name: "stone_pickaxe", count: 1, durability: 0.62 }, { name: "cobblestone", count: 12 }, ...Array.from({ length: 7 }, () => null)];
		const hotbar = { selected: 1, slots };

		const inWorld: unknown = parseModScreen({ screen: "world", hotbar }).unwrap("world").hotbar;
		const inChat: unknown = parseModScreen({ screen: "chat", title: "Chat", hotbar }).unwrap("chat").hotbar;

		expect(inWorld).toEqual({
			selected: 1,
			slots: [{ name: "stone_pickaxe", count: 1, durability: 0.62 }, { name: "cobblestone", count: 12, durability: null }, ...Array.from({ length: 7 }, () => null)],
		});
		expect(inChat).toEqual(inWorld);
		expect(parseModScreen({ screen: "inventory", title: "Inventory", hotbar }).isErr()).toBe(true);
		expect(parseModScreen({ screen: "world", hotbar: { selected: 9, slots } }).isErr()).toBe(true);
		expect(parseModScreen({ screen: "world", hotbar: { selected: 0, slots: slots.slice(1) } }).isErr()).toBe(true);
		expect(
			parseModScreen({ screen: "world", hotbar: { selected: 0, slots: [{ name: "Diamond Sword", count: 1, enchantments: ["Sharpness V"] }, ...slots.slice(1)] } }).unwrap("extra").hotbar?.slots[0],
		).toEqual({
			name: "Diamond Sword",
			count: 1,
			durability: null,
		});
	});
});
