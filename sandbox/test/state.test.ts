import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { fairState, STATE_LINE_CHARS, STATE_TEXT_CHARS, stateText } from "../../mcsdk/src/state.ts";
import type { ChatLine, Crosshair, HeightGrid, InReach, Observation, ScreenCues, SeenEntity, Slot, VisibleSurface } from "../../mcsdk/src/public.ts";
import { Game } from "../src/game.ts";
import { fence } from "../src/bridge/ids.ts";
import { GameSim } from "./sim/game-sim.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { World } from "./sim/world.ts";

/** A PNG's signature and IHDR chunk, which `fairState` must not read: the observation's `width` and `height` give the frame's size. */
const pngHeader = (width: number, height: number): string => {
	const bytes = Buffer.alloc(24);

	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(bytes);
	bytes.writeUInt32BE(width, 16);
	bytes.writeUInt32BE(height, 20);

	return bytes.toString("base64");
};

/** Names as long as the mod lets through, so the size bound is tested at its worst. */
const name = gs.text({ minSize: 1, maxSize: 200 });

const tenth = (tc: hegel.TestCase, min: number, max: number): number => tc.draw(gs.integers({ minValue: min * 10, maxValue: max * 10 })) / 10;

const stack = gs.composite((tc) => ({ name: tc.draw(name), count: tc.draw(gs.integers({ minValue: 1, maxValue: 64 })) }));

const hotbarStack = gs.composite((tc) => ({ ...tc.draw(stack), durability: null }));

const inventorySlot = gs.composite((tc): Slot => ({
	group: tc.draw(gs.sampledFrom(["hotbar", "inventory", "armor", "offhand"] as const)),
	index: tc.draw(gs.integers({ minValue: 0, maxValue: 26 })),
	item: tc.draw(stack),
}));

const CELLS = ["0", "+0.5", "-6", "-3", "-2..+1.5?", ">=+2?", "<=-3.5?", "?"];

const grid = gs.composite((tc): HeightGrid => {
	const width = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
	const fluid = (): string | null => tc.draw(gs.optional(gs.sampledFrom(["water", "lava"])));
	const names = Array.from({ length: 5 }, () => Array.from({ length: width }, fluid));

	return {
		turn: tc.draw(gs.sampledFrom(["grid lined up with your view", "grid turned 30° left of your view", "grid turned 15° right of your view"])),
		rows: names.map((row) => row.map((fluidName) => (fluidName === null ? tc.draw(gs.sampledFrom(CELLS)) : null))),
		names,
	};
});

const entity = (frame: { width: number; height: number }) =>
	gs.composite((tc): SeenEntity => {
		const left = tc.draw(gs.integers({ minValue: 0, maxValue: frame.width - 8 }));
		const top = tc.draw(gs.integers({ minValue: 0, maxValue: frame.height - 8 }));

		return {
			kind: tc.draw(name),
			box: { left, top, right: tc.draw(gs.integers({ minValue: left + 8, maxValue: frame.width })), bottom: tc.draw(gs.integers({ minValue: top + 8, maxValue: frame.height })) },
			item: null,
			blocks: tc.draw(gs.optional(gs.integers({ minValue: 1, maxValue: 12 }))) ?? null,
			name: null,
		};
	});

/** Numbers and names a server or the debug screen knows and a player does not, smuggled beside the observation's own fields. */
const SMUGGLED = { position: { x: 81234.5, y: 64, z: -97531.25 }, biome: "SMUGGLED_BIOME", light: { block: 13, sky: 15 }, seed: 424242 };

/** An observation the mod could send, with smuggled fields beside it, and the size of its frame. */
type Drawn = { observation: Observation; frame: { width: number; height: number } };

const observation = gs.composite((tc): Drawn => {
	const frame = { width: tc.draw(gs.integers({ minValue: 320, maxValue: 2560 })), height: tc.draw(gs.integers({ minValue: 180, maxValue: 1440 })) };
	const inGame = tc.draw(gs.booleans());

	const observation: Observation = {
		...SMUGGLED,
		frame: "b:1",
		...frame,
		png: tc.draw(gs.sampledFrom([null, pngHeader(1, 1)])),
		capturedAt: new Date(0).toISOString(),
		screen: { id: 1, kind: inGame ? "game" : tc.draw(gs.sampledFrom(["inventory", "container", "death", "menu"] as const)), title: inGame ? null : tc.draw(name) },
		hud: tc.draw(
			gs.optional(
				gs.composite((d) => ({
					health: d.draw(gs.integers({ minValue: 0, maxValue: 20 })),
					hunger: d.draw(gs.integers({ minValue: 0, maxValue: 20 })),
					armor: d.draw(gs.integers({ minValue: 0, maxValue: 20 })),
					air: d.draw(gs.optional(gs.integers({ minValue: 0, maxValue: 10 }))),
					xpLevel: d.draw(gs.integers({ minValue: 0, maxValue: 100 })),
				})),
			),
		),
		hotbar: tc.draw(gs.optional(gs.composite((d) => ({ slots: Array.from({ length: 9 }, () => d.draw(gs.optional(hotbarStack))), selected: d.draw(gs.integers({ minValue: 0, maxValue: 8 })) })))),
		slots: [],
		carried: null,
		camera: tc.draw(gs.optional(gs.composite((d) => ({ yaw: tenth(d, -180, 179.9), pitch: tenth(d, -90, 90) })))),
		coordinates: null,
		inBlock: tc.draw(
			gs.optional(
				gs.composite((d) => ({
					x: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
					y: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
					z: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
				})),
			),
		),
		effects: tc.draw(
			gs.optional(
				gs.arrays(
					gs.composite((d) => ({ name: d.draw(name), level: d.draw(gs.integers({ minValue: 1, maxValue: 12 })) })),
					{ maxSize: 12 },
				),
			),
		),
		inventory: tc.draw(gs.optional(gs.arrays(inventorySlot, { maxSize: 41 }))),
		sky: tc.draw(gs.optional(gs.sampledFrom(["day", "dusk", "night", "dawn"] as const))),
		weather: tc.draw(gs.optional(gs.sampledFrom(["clear", "rain", "thunder"] as const))),
		crosshair: tc.draw(
			gs.optional(
				gs.oneOf<Crosshair>(
					gs.just({ kind: "nothing" } as const),
					gs.composite((d) => ({
						kind: "target" as const,
						name: d.draw(name),
						blocks: d.draw(gs.optional(gs.integers({ minValue: 1, maxValue: 12 }))),
						inReach: d.draw(gs.optional(gs.booleans())),
					})),
				),
			),
		),
		entities: tc.draw(gs.optional(gs.arrays(entity(frame), { maxSize: 8 }))),
		visibleSurfaces: tc.draw(gs.optional(gs.arrays(surface(frame), { maxSize: 16 }))),
		screenCues: tc.draw(gs.optional(screenCues)),
		subtitles: tc.draw(
			gs.optional(
				gs.arrays(
					gs.composite((d) => ({ text: d.draw(gs.sampledFrom(["Zombie groans", "Water flows"])), cue: d.draw(gs.sampledFrom(["left", "right", null] as const)) })),
					{ maxSize: 8 },
				),
			),
		),
		heightGrid: tc.draw(gs.optional(grid)),
	};

	return { observation, frame };
});

const screenCues = gs.composite((tc): ScreenCues => ({
	crack: tc.draw(gs.optional(gs.integers({ minValue: 0, maxValue: 9 }))),
	attack: tc.draw(gs.optional(gs.composite((d) => ({ where: d.draw(gs.sampledFrom(["crosshair", "hotbar"] as const)), eighths: d.draw(gs.integers({ minValue: 0, maxValue: 8 })) })))),
	overlays: tc.draw(gs.arrays(gs.sampledFrom(["fire", "water", "powderSnow", "inWall", "portal"] as const), { maxSize: 5, unique: true })),
	furnace: tc.draw(
		gs.optional(gs.composite((d) => ({ flame: d.draw(gs.optional(gs.integers({ minValue: 1, maxValue: 8 }))), arrow: d.draw(gs.optional(gs.integers({ minValue: 1, maxValue: 8 }))) }))),
	),
	actionBar: tc.draw(gs.optional(gs.text({ minSize: 1, maxSize: 120 }))),
	title: tc.draw(gs.optional(gs.text({ minSize: 1, maxSize: 120 }))),
	subtitle: tc.draw(gs.optional(gs.text({ minSize: 1, maxSize: 120 }))),
}));

const surface = (frame: { width: number; height: number }) =>
	gs.composite((tc): VisibleSurface => {
		const left = tc.draw(gs.integers({ minValue: 0, maxValue: frame.width - 1 }));
		const top = tc.draw(gs.integers({ minValue: 0, maxValue: frame.height - 1 }));
		const degrees = gs.integers({ minValue: -180, maxValue: 180 });

		return {
			name: tc.draw(name),
			box: { left, top, right: tc.draw(gs.integers({ minValue: left + 1, maxValue: frame.width })), bottom: tc.draw(gs.integers({ minValue: top + 1, maxValue: frame.height })) },
			cells: tc.draw(gs.integers({ minValue: 1, maxValue: 576 })),
			turn: { yaw: tc.draw(degrees), pitch: tc.draw(degrees) },
			blocks: tc.draw(gs.optional(gs.integers({ minValue: 1, maxValue: 12 }))),
		};
	});

const chatLines = gs.arrays(
	gs.composite((tc): ChatLine => ({ sender: tc.draw(gs.optional(name)), text: tc.draw(gs.text({ maxSize: 256 })) })),
	{ maxSize: 8 },
);

test("property: the state copies what the observation shows and derives the rest from it, with nothing else; its text stays within its bounds", () =>
	hegel.test((tc) => {
		const { observation: seen, frame } = tc.draw(observation);
		const chat = tc.draw(chatLines);
		const state = fairState(seen, chat);
		const text = stateText(state);

		expect(state.screen).toEqual(seen.screen === null ? null : { kind: seen.screen.kind, title: seen.screen.title });
		expect([state.hud, state.hotbar, state.camera, state.inBlock, state.effects, state.inventory, state.sky, state.weather]).toEqual([
			seen.hud,
			seen.hotbar,
			seen.camera,
			seen.inBlock,
			seen.effects,
			seen.inventory,
			seen.sky,
			seen.weather,
		]);
		expect(state.chat).toEqual(chat.slice(-3));

		const crosshair = seen.crosshair ?? null;

		const inReach: InReach | null =
			crosshair === null || (crosshair.kind === "target" && crosshair.inReach === null)
				? null
				: crosshair.kind === "target" && crosshair.inReach === true && crosshair.blocks !== null
					? { kind: "target", name: crosshair.name, blocks: crosshair.blocks }
					: { kind: "nothing" };

		expect(state.crosshair).toEqual(inReach);
		expect(state.entities?.map(({ kind }) => kind) ?? null).toEqual(seen.entities?.map(({ kind }) => kind) ?? null);

		for (const [i, { side }] of (state.entities ?? []).entries()) {
			const box = seen.entities?.[i]?.box;
			const centre = box === undefined ? 0 : (box.left + box.right) / 2;

			expect(side === "left" ? centre < frame.width / 3 : side === "right" ? centre > (frame.width * 2) / 3 : centre >= frame.width / 3 && centre <= (frame.width * 2) / 3).toBe(true);
		}

		expect(state.subtitles).toEqual(seen.subtitles ?? null);
		expect(state.ground === null).toBe((seen.heightGrid ?? null) === null);
		expect(state.surfaces?.map(({ name, blocks }) => [name, blocks]) ?? null).toEqual(seen.visibleSurfaces?.map(({ name, blocks }) => [name, blocks]) ?? null);

		expect(state.cues).toEqual(seen.screenCues ?? null);

		const everything = `${JSON.stringify(state)}\n${text}`;

		for (const smuggled of ["81234", "97531", "SMUGGLED_BIOME", "424242", "position", "biome", "light", "seed"]) expect(everything).not.toContain(smuggled);
		expect(Object.keys(state).toSorted()).toEqual([
			"camera",
			"chat",
			"coordinates",
			"crosshair",
			"cues",
			"effects",
			"entities",
			"ground",
			"hotbar",
			"hud",
			"inBlock",
			"inventory",
			"screen",
			"sky",
			"subtitles",
			"surfaces",
			"weather",
		]);
		expect(text.length).toBeLessThanOrEqual(STATE_TEXT_CHARS);

		for (const line of text.split("\n")) expect(line.length).toBeLessThanOrEqual(STATE_LINE_CHARS);
	}));

const fairStateBase: Observation = {
	frame: "b:1",
	width: 854,
	height: 480,
	png: null,
	capturedAt: new Date(0).toISOString(),
	screen: { id: 1, kind: "game", title: null },
	hud: null,
	hotbar: null,
	slots: [],
	carried: null,
	camera: null,
	inBlock: null,
	coordinates: null,
	effects: null,
	inventory: null,
	sky: null,
	weather: null,
	heightGrid: null,
	crosshair: null,
	entities: null,
	visibleSurfaces: null,
	screenCues: null,
	subtitles: null,
};

test("the ground names the cells straight ahead, then the fluids and deep drops beside them, nearest first", () => {
	const ground: HeightGrid = {
		turn: "grid turned 30° left of your view",
		rows: [
			["0", "0", "0", "-6", "0"],
			["0", null, "0", "0", "0"],
			["0", "0", "+1", ">=+2?", "?"],
			["0", "0", "0", "0", "0"],
			["0", "0", "<=-3.5?", "0", "0"],
		],
		names: [
			[null, null, null, null, null],
			[null, "lava", null, null, null],
			[null, null, null, null, null],
			[null, null, null, null, null],
			[null, null, null, null, null],
		],
	};

	const seen = fairState({ ...fairStateBase, heightGrid: ground });

	expect(seen.ground).toBe("1-5 ahead: 0 0 +1 >=+2? ? (grid 30° left); lava 2 ahead 1 left; drop <=-3.5? 3 ahead 2 right; drop -6 4 ahead 2 left");
});

test("with the own column the ground starts at the feet, names a fluid there, and keeps a hidden one unknown", () => {
	const wide = (feet: string | null, beside: string | null, names: (string | null)[]): HeightGrid => ({
		from: 0,
		turn: "grid lined up with your view",
		rows: [
			["0", "0", "0", "0", "0", "0", "0"],
			[beside, "0", "0", "0", "0", "0", "0"],
			[feet, "0", "+0.5", "?", "?", "?", "-1"],
			["0", "0", "0", "0", "0", "0", "0"],
			["0", "0", "0", "0", "0", "0", "0"],
		],
		names: [Array(7).fill(null), [names[1] ?? null, ...Array(6).fill(null)], [names[2] ?? null, ...Array(6).fill(null)], Array(7).fill(null), Array(7).fill(null)],
	});

	expect(fairState({ ...fairStateBase, heightGrid: wide("?", "0", []) }).ground).toBe("feet ?; 1-6 ahead: 0 +0.5 ? ? ? -1");
	expect(fairState({ ...fairStateBase, heightGrid: wide(null, null, [null, "lava", "water"]) }).ground).toBe("feet water; 1-6 ahead: 0 +0.5 ? ? ? -1; lava 1 left of the feet");
	expect(fairState({ ...fairStateBase, heightGrid: wide("0", "-4", []) }).ground).toBe("feet 0; 1-6 ahead: 0 +0.5 ? ? ? -1; drop -4 1 left of the feet");
});

test("the state text names the nearest entities in view with their game id, a rounded distance and their side, and the position from the start only when the run reads it", () => {
	const box = (left: number) => ({ left, top: 100, right: left + 60, bottom: 300 });

	const entities: SeenEntity[] = [
		{ kind: "cow", box: box(780), item: null, blocks: 9, name: null },
		{ kind: "zombie", box: box(10), item: null, blocks: 4, name: null },
		{ kind: "skeleton", box: box(400), item: null, blocks: null, name: null },
		{ kind: "pig", box: box(10), item: null, blocks: 3, name: null },
		{ kind: "sheep", box: box(10), item: null, blocks: 5, name: null },
		{ kind: "spider", box: box(10), item: null, blocks: 6, name: null },
	];

	const text = stateText(fairState({ ...fairStateBase, entities, coordinates: { x: 12.34, y: 64, z: -3 } }));

	expect(text).toContain("nearby: pig 3 left, zombie 4 left, sheep 6 left, spider 6 left, 2 more");
	expect(text).toContain("at 12.3 64.0 -3.0 (x y z from the start)");
	expect(stateText(fairState({ ...fairStateBase, entities: [entities[0]!] }))).toContain("nearby: cow 10 right");
	expect(stateText(fairState({ ...fairStateBase, entities: [] }))).toContain("nearby: no entities in view");
	expect(stateText(fairState(fairStateBase))).not.toContain("x y z from the start");
});

test("another player is shown with its name in the entities and the state text", () => {
	const entities: SeenEntity[] = [{ kind: "player", box: { left: 700, top: 100, right: 760, bottom: 300 }, item: null, blocks: 5, name: "lamo_e5" }];

	const seen = fairState({ ...fairStateBase, entities });

	expect(seen.entities).toEqual([{ kind: "player", item: null, blocks: 5, name: "lamo_e5", side: "right", size: "large" }]);
	expect(stateText(seen)).toContain("nearby: player (lamo_e5) 6 right");
});

test("a named dropped item is shown with its name in the entities, and an unnamed one is plain", () => {
	const entities: SeenEntity[] = [
		{ kind: "item", box: { left: 400, top: 300, right: 440, bottom: 340 }, item: "oak_log", blocks: 3, name: null },
		{ kind: "item", box: { left: 100, top: 300, right: 110, bottom: 310 }, item: null, blocks: null, name: null },
	];

	const seen = fairState({ ...fairStateBase, entities });

	expect(seen.entities).toEqual([
		{ kind: "item", item: "oak_log", blocks: 3, name: null, side: "ahead", size: "small" },
		{ kind: "item", item: null, blocks: null, name: null, side: "left", size: "small" },
	]);
	expect(stateText(seen)).toContain("nearby: item (oak_log) 3 ahead, item left");
});

test("surfaces are placed across and down the frame, sized by their share of the grid, and named in the text", () => {
	const surfaces: VisibleSurface[] = [
		{ name: "grass_block", box: { left: 0, top: 240, right: 854, bottom: 480 }, cells: 200, turn: { yaw: 0, pitch: 30 }, blocks: null },
		{ name: "oak_log", box: { left: 600, top: 150, right: 640, bottom: 250 }, cells: 4, turn: { yaw: 25, pitch: -5 }, blocks: 7 },
	];

	const seen = fairState({ ...fairStateBase, visibleSurfaces: surfaces });

	expect(seen.surfaces).toEqual([
		{ name: "grass_block", side: "ahead", level: "low", size: "large", blocks: null },
		{ name: "oak_log", side: "right", level: "middle", size: "small", blocks: 7 },
	]);
	expect(stateText(seen)).toContain("surfaces: grass_block ahead low large, oak_log right middle small 7b");
	expect(fairState({ ...fairStateBase, visibleSurfaces: [] }).surfaces).toEqual([]);
	expect(fairState(fairStateBase).surfaces).toBeNull();
});

test("the cues are named in one line, each only while drawn, and a report of nothing says so", () => {
	const cues: ScreenCues = {
		crack: 4,
		attack: { where: "crosshair", eighths: 5 },
		overlays: ["fire", "water"],
		furnace: { flame: 6, arrow: null },
		actionBar: "Sleeping through the night",
		title: "Day 3",
		subtitle: null,
	};

	const seen = fairState({ ...fairStateBase, screenCues: cues });
	const nothing: ScreenCues = { crack: null, attack: null, overlays: [], furnace: null, actionBar: null, title: null, subtitle: null };

	expect(seen.cues).toEqual(cues);
	expect(stateText(seen)).toContain('cues: crack stage 4/9; attack bar 5/8 at the crosshair; overlays fire water; furnace flame 6/8; action bar "Sleeping through the night"; title "Day 3"');
	expect(stateText(fairState({ ...fairStateBase, screenCues: nothing }))).toContain("cues: none drawn");
	expect(stateText(fairState(fairStateBase))).not.toContain("cues:");
	expect(fairState(fairStateBase).cues).toBeNull();
});

test("caption rows are copied as drawn, and the text puts the arrow on the side vanilla draws it", () => {
	const subtitles = [
		{ text: "Zombie groans", cue: "left" as const },
		{ text: "Water flows", cue: null },
		{ text: "Skeleton rattles", cue: "right" as const },
	];

	const seen = fairState({ ...fairStateBase, subtitles });

	expect(seen.subtitles).toEqual(subtitles);
	expect(stateText(seen)).toContain("subtitles: < Zombie groans, Water flows, Skeleton rattles >");
	expect(stateText(fairState({ ...fairStateBase, subtitles: [] }))).toContain("subtitles: none");
	expect(fairState(fairStateBase).subtitles).toBeNull();
	expect(stateText(fairState(fairStateBase))).not.toContain("subtitles");
});

test("property: over the simulator's states, the state matches the observation and its entities are placed and sized in the frame", () =>
	hegel.testAsync(
		async (tc) => {
			const clock = new VirtualClock(0);
			const world = new World();
			const entities = [{ kind: "skeleton", box: { left: 400, top: 100, right: 460, bottom: 300 }, item: null, blocks: 7, name: null }];
			const visibleSurfaces = [{ name: "stone", box: { left: 0, top: 300, right: 854, bottom: 480 }, cells: 120, turn: { yaw: 0, pitch: 25 }, blocks: 3 }];

			const sim = new GameSim({
				clock,
				world,
				crosshair: { kind: "target", name: "oak_log", blocks: tc.draw(gs.integers({ minValue: 1, maxValue: 12 })), inReach: tc.draw(gs.booleans()) },
				entities,
				visibleSurfaces,
			});

			void sim.start();
			await clock.advance(200);
			const game = new Game(sim, clock);
			(await clock.until(game.start())).unwrap();

			for (const _ of Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) })) {
				await clock.until(game.look("t", fence(1), { yaw: tc.draw(gs.integers({ minValue: -90, maxValue: 90 })), pitch: 0 }));
				await clock.until(game.move("t", fence(1), { forward: 1, strafe: 0, gait: "walk", durationMs: tc.draw(gs.integers({ minValue: 100, maxValue: 1500 })) }));
			}

			const dump = await clock.until(game.state(["crosshair", "entities"]));
			const seen = await clock.until(game.observe(["crosshair", "entities"]));

			expect(dump?.state).toEqual(seen === null ? undefined : fairState(seen));
			expect(dump?.state.camera).toEqual(world.camera());
			expect(dump?.state.inBlock).toEqual(world.inBlock());
			expect(dump?.state.entities).toEqual([{ kind: "skeleton", item: null, blocks: 7, name: null, side: "ahead", size: "large" }]);
			expect(dump?.text).toContain("nearby: skeleton 8 ahead");
			expect(dump?.state.surfaces).toBeNull();
			expect(dump?.state.cues).toBeNull();
			const surfaces = await clock.until(game.state(["visibleSurfaces"]));
			expect(surfaces?.state.surfaces).toEqual([{ name: "stone", side: "ahead", level: "low", size: "large", blocks: 3 }]);
			expect(surfaces?.state.entities).toBeNull();

			sim.stop();
		},
		{ testCases: 15 },
	));
