import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { fairState, STATE_LINE_CHARS, STATE_TEXT_CHARS, stateText } from "../../mcsdk/src/state.ts";
import type { ChatLine, Crosshair, FairState, HeightGrid, HotbarStack, InReach, NearCell, Observation, ScreenCues, SeenEntity, Slot, VisibleSurface } from "../../mcsdk/src/public.ts";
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

/** A draw that is absent half the time, as an optional field is. */
const optional = <T>(generator: gs.Generator<T>): gs.Generator<T | undefined> => gs.optional(generator).map((value) => value ?? undefined);

const stack = gs.composite((tc) => ({ name: tc.draw(name), count: tc.draw(gs.integers({ minValue: 1, maxValue: 64 })) }));

const hotbarStack = gs.composite((tc): HotbarStack => tc.draw(stack));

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

	const cell = (): NearCell => ({ ground: tc.draw(gs.sampledFrom(["0", "+1", "-1", "-3", "-3.5", "-7", "<=-8?"])), fluid: tc.draw(optional(gs.sampledFrom(["water", "lava"]))) });
	const way = () => [cell(), cell(), cell()];

	return {
		turn: tc.draw(gs.sampledFrom(["grid lined up with your view", "grid turned 30° left of your view", "grid turned 15° right of your view"])),
		rows: names.map((row) => row.map((fluidName) => (fluidName === null ? tc.draw(gs.sampledFrom(CELLS)) : null))),
		names,
		near: tc.draw(gs.booleans()) ? { here: cell(), forward: way(), back: way(), left: way(), right: way() } : undefined,
	};
});

const entity = (frame: { width: number; height: number }) =>
	gs.composite((tc): SeenEntity => {
		const left = tc.draw(gs.integers({ minValue: 0, maxValue: frame.width - 8 }));
		const top = tc.draw(gs.integers({ minValue: 0, maxValue: frame.height - 8 }));

		return {
			kind: tc.draw(name),
			box: { left, top, right: tc.draw(gs.integers({ minValue: left + 8, maxValue: frame.width })), bottom: tc.draw(gs.integers({ minValue: top + 8, maxValue: frame.height })) },
			blocks: tc.draw(optional(gs.integers({ minValue: 1, maxValue: 12 }))),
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
		png: tc.draw(optional(gs.just(pngHeader(1, 1)))),
		capturedAt: new Date(0).toISOString(),
		screen: { id: 1, kind: inGame ? "game" : tc.draw(gs.sampledFrom(["inventory", "container", "death", "menu"] as const)), title: inGame ? undefined : tc.draw(name) },
		hud: tc.draw(
			optional(
				gs.composite((d) => ({
					health: d.draw(gs.integers({ minValue: 0, maxValue: 20 })),
					hunger: d.draw(optional(gs.integers({ minValue: 0, maxValue: 20 }))),
					armor: d.draw(gs.integers({ minValue: 0, maxValue: 20 })),
					air: d.draw(optional(gs.integers({ minValue: 0, maxValue: 10 }))),
					xpLevel: d.draw(gs.integers({ minValue: 0, maxValue: 100 })),
				})),
			),
		),
		hotbar: tc.draw(optional(gs.composite((d) => ({ slots: Array.from({ length: 9 }, () => d.draw(gs.optional(hotbarStack))), selected: d.draw(gs.integers({ minValue: 0, maxValue: 8 })) })))),
		slots: [],
		camera: tc.draw(optional(gs.composite((d) => ({ yaw: tenth(d, -180, 179.9), pitch: tenth(d, -90, 90) })))),
		inBlock: tc.draw(
			optional(
				gs.composite((d) => ({
					x: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
					y: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
					z: d.draw(gs.integers({ minValue: 0, maxValue: 99 })) / 100,
				})),
			),
		),
		effects: tc.draw(
			optional(
				gs.arrays(
					gs.composite((d) => ({ name: d.draw(name), level: d.draw(gs.integers({ minValue: 1, maxValue: 12 })) })),
					{ maxSize: 12 },
				),
			),
		),
		inventory: tc.draw(optional(gs.arrays(inventorySlot, { maxSize: 41 }))),
		sky: tc.draw(optional(gs.sampledFrom(["day", "dusk", "night", "dawn"] as const))),
		weather: tc.draw(optional(gs.sampledFrom(["clear", "rain", "thunder"] as const))),
		crosshair: tc.draw(
			optional(
				gs.oneOf<Crosshair>(
					gs.just({ kind: "nothing" } as const),
					gs.composite((d) => ({
						kind: "target" as const,
						name: d.draw(name),
						blocks: d.draw(optional(gs.integers({ minValue: 1, maxValue: 12 }))),
						inReach: d.draw(optional(gs.booleans())),
					})),
				),
			),
		),
		entities: tc.draw(optional(gs.arrays(entity(frame), { maxSize: 8 }))),
		visibleSurfaces: tc.draw(optional(gs.arrays(surface(frame), { maxSize: 16 }))),
		screenCues: tc.draw(optional(screenCues)),
		subtitles: tc.draw(
			optional(
				gs.arrays(
					gs.composite((d) => ({ text: d.draw(gs.sampledFrom(["Zombie groans", "Water flows"])), cue: d.draw(gs.sampledFrom(["left", "right", undefined] as const)) })),
					{ maxSize: 8 },
				),
			),
		),
		heightGrid: tc.draw(optional(grid)),
	};

	return { observation, frame };
});

const screenCues = gs.composite((tc): ScreenCues => ({
	crack: tc.draw(optional(gs.integers({ minValue: 0, maxValue: 9 }))),
	attack: tc.draw(optional(gs.composite((d) => ({ where: d.draw(gs.sampledFrom(["crosshair", "hotbar"] as const)), eighths: d.draw(gs.integers({ minValue: 0, maxValue: 8 })) })))),
	overlays: tc.draw(gs.arrays(gs.sampledFrom(["fire", "water", "powderSnow", "inWall", "portal"] as const), { maxSize: 5, unique: true })),
	furnace: tc.draw(optional(gs.composite((d) => ({ flame: d.draw(optional(gs.integers({ minValue: 1, maxValue: 8 }))), arrow: d.draw(optional(gs.integers({ minValue: 1, maxValue: 8 }))) })))),
	actionBar: tc.draw(optional(gs.text({ minSize: 1, maxSize: 120 }))),
	title: tc.draw(optional(gs.text({ minSize: 1, maxSize: 120 }))),
	subtitle: tc.draw(optional(gs.text({ minSize: 1, maxSize: 120 }))),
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
			blocks: tc.draw(optional(gs.integers({ minValue: 1, maxValue: 12 }))),
		};
	});

const chatLines = gs.arrays(
	gs.composite((tc): ChatLine => ({ sender: tc.draw(optional(name)), text: tc.draw(gs.text({ maxSize: 256 })) })),
	{ maxSize: 8 },
);

test("property: the state copies what the observation shows and derives the rest from it, with nothing else; its text stays within its bounds", () =>
	hegel.test((tc) => {
		const { observation: seen, frame } = tc.draw(observation);
		const chat = tc.draw(chatLines);
		const state = fairState(seen, chat);
		const text = stateText(state);

		expect(state.screen).toEqual(seen.screen === undefined ? undefined : { kind: seen.screen.kind, title: seen.screen.title });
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

		const crosshair = seen.crosshair;

		const inReach: InReach | undefined =
			crosshair === undefined || (crosshair.kind === "target" && crosshair.inReach === undefined)
				? undefined
				: crosshair.kind === "target" && crosshair.inReach === true && crosshair.blocks !== undefined
					? { kind: "target", name: crosshair.name, blocks: crosshair.blocks }
					: { kind: "nothing" };

		expect(state.crosshair).toEqual(inReach);
		expect(state.entities?.map(({ kind }) => kind)).toEqual(seen.entities?.map(({ kind }) => kind));

		for (const [i, { side }] of (state.entities ?? []).entries()) {
			const box = seen.entities?.[i]?.box;
			const centre = box === undefined ? 0 : (box.left + box.right) / 2;

			expect(side === "left" ? centre < frame.width / 3 : side === "right" ? centre > (frame.width * 2) / 3 : centre >= frame.width / 3 && centre <= (frame.width * 2) / 3).toBe(true);
		}

		expect(state.subtitles).toEqual(seen.subtitles);
		expect(state.ground === undefined).toBe(seen.heightGrid === undefined);
		expect(state.surfaces?.map(({ name, blocks }) => [name, blocks])).toEqual(seen.visibleSurfaces?.map(({ name, blocks }) => [name, blocks]));

		expect(state.cues).toEqual(seen.screenCues);

		const everything = `${JSON.stringify(state)}\n${text}`;

		for (const smuggled of ["81234", "97531", "SMUGGLED_BIOME", "424242", "position", "biome", "light", "seed"]) expect(everything).not.toContain(smuggled);

		const allowed = [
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
		];

		for (const key of Object.keys(state)) expect(allowed).toContain(key);
		expect(Object.values(state).every((value) => value !== undefined)).toBe(true);
		expect(text.length).toBeLessThanOrEqual(STATE_TEXT_CHARS);

		for (const line of text.split("\n")) if (!line.startsWith("hotbar")) expect(line.length).toBeLessThanOrEqual(STATE_LINE_CHARS);
	}));

const fairStateBase: Observation = {
	frame: "b:1",
	width: 854,
	height: 480,
	capturedAt: new Date(0).toISOString(),
	screen: { id: 1, kind: "game" },
	slots: [],
};

const flat = (ground = "0"): NearCell[] => [{ ground }, { ground }, { ground }];

test("the ground names what the guards stop for on the near ground, the nearest on each way first, then the cells straight ahead and the fluids beside them", () => {
	const ground: HeightGrid = {
		turn: "grid turned 30° left of your view",
		rows: [Array(5).fill("0"), ["0", null, "0", "0", "0"], ["0", "0", "+1", ">=+2?", "?"], Array(5).fill("0"), ["0", "0", "0", null, "0"]],
		names: [Array(5).fill(null), [null, "lava", null, null, null], Array(5).fill(null), Array(5).fill(null), [null, null, null, "water", null]],
		near: {
			here: { ground: "0" },
			forward: [{ ground: "0" }, { ground: "-1" }, { ground: "-7" }],
			back: flat("-3"),
			left: [{ ground: "-1", fluid: "water" }, { ground: "0", fluid: "lava" }, { ground: "0" }],
			right: [{ ground: "0" }, { ground: "<=-8?" }, { ground: "-3.5" }],
		},
	};

	expect(fairState({ ...fairStateBase, heightGrid: ground }).ground).toBe(
		"water 1 left; drop 8+ deep 2 right; drop 7 deep 3 ahead; 1-5 ahead: 0 0 +1 >=+2? ? (grid 30° left); lava 2 ahead 1 left; water 4 ahead 2 right",
	);
});

test("with the feet in water the ground says so and names no water on the ways, as the water guard does", () => {
	const ground: HeightGrid = {
		turn: "grid lined up with your view",
		rows: Array.from({ length: 5 }, () => Array(5).fill("0")),
		near: {
			here: { ground: "-1", fluid: "water" },
			forward: flat(),
			back: [{ ground: "-1", fluid: "water" }, ...flat().slice(1)],
			left: flat(),
			right: [{ ground: "0", fluid: "lava" }, ...flat().slice(1)],
		},
	};

	expect(fairState({ ...fairStateBase, heightGrid: ground }).ground).toBe("feet in water; lava 1 right; 1-5 ahead: 0 0 0 0 0");
});

test("with the own column the ground starts at the feet, names a fluid there, and keeps a hidden one unknown", () => {
	const wide = (feet: string | null, name: string | null, beside: string | null = null): HeightGrid => ({
		from: 0,
		turn: "grid lined up with your view",
		rows: [Array(7).fill("0"), [beside === null ? "0" : null, ...Array(6).fill("0")], [feet, "0", "+0.5", "?", "?", "?", "-1"], Array(7).fill("0"), Array(7).fill("0")],
		names: [Array(7).fill(null), [beside, ...Array(6).fill(null)], [name, ...Array(6).fill(null)], Array(7).fill(null), Array(7).fill(null)],
	});

	expect(fairState({ ...fairStateBase, heightGrid: wide("?", null) }).ground).toBe("feet ?; 1-6 ahead: 0 +0.5 ? ? ? -1");
	expect(fairState({ ...fairStateBase, heightGrid: wide(null, "water", "lava") }).ground).toBe("feet water; 1-6 ahead: 0 +0.5 ? ? ? -1; lava 1 left of the feet");
});

test("a text over its budget keeps the status, view, entities, ground, around, hotbar and chat lines whole and cuts the surfaces and the inventory", () => {
	const stack = (name: string) => ({ name, count: 64 });

	const state: FairState = {
		screen: { kind: "game" },
		hud: { health: 20, hunger: 20, armor: 0, xpLevel: 0 },
		camera: { yaw: 121, pitch: 46 },
		coordinates: { x: 4.1, y: 70, z: -223.3 },
		inBlock: { x: 0.6, y: 0, z: 0.17 },
		crosshair: { kind: "target", name: "oak_log", blocks: 1 },
		hotbar: { slots: ["oak_log", "oak_planks", "stick", "cobblestone"].map(stack), selected: 0 },
		inventory: ["birch_log", "spruce_log", "andesite", "diorite", "granite", "gravel", "flint", "sand"].map((name, index) => ({ group: "inventory" as const, index, item: stack(name) })),
		entities: [{ kind: "player", name: "Wren", blocks: 3, side: "ahead", size: "large" }],
		ground: "drop 7 deep 3 ahead; 1-5 ahead: 0 0 0 0 0",
		surfaces: ["short_grass", "stone", "leaf_litter", "oak_log"].map((name) => ({ name, side: "ahead" as const, level: "middle" as const, size: "medium" as const, blocks: 4 })),
		around: [
			{ name: "oak_log", blocks: 1, heading: "ahead", vertical: "up" },
			{ name: "player", blocks: 3, heading: "ahead" },
			{ name: "birch_log", blocks: 4, heading: "behind-left", vertical: "up" },
			{ name: "coal_ore", blocks: 12, heading: "left", vertical: "down" },
			{ name: "iron_ore", blocks: 20, heading: "right", vertical: "down" },
		],
		chat: [
			{ sender: "Wren", text: "I have the table down by the birch trees, bring logs" },
			{ sender: "Basil", text: "mining iron on the left side of the hill" },
		],
	};

	const text = stateText(state);
	const lines = text.split("\n");

	expect(text.length).toBe(STATE_TEXT_CHARS);
	expect(lines.slice(0, 7).map((line) => line.split(/[ :,]/)[0])).toEqual(["screen", "camera", "nearby", "ground", "around", "hotbar", "chat"]);
	expect(lines.slice(0, 7).some((line) => line.endsWith("…"))).toBe(false);
	expect(lines.at(-1)?.endsWith("…")).toBe(true);
});

test("the state text names the nearest entities in view with their game id, a rounded distance and their side, and the position from the start only when the run reads it", () => {
	const box = (left: number) => ({ left, top: 100, right: left + 60, bottom: 300 });

	const entities: SeenEntity[] = [
		{ kind: "cow", box: box(780), blocks: 9 },
		{ kind: "zombie", box: box(10), blocks: 4 },
		{ kind: "skeleton", box: box(400) },
		{ kind: "pig", box: box(10), blocks: 3 },
		{ kind: "sheep", box: box(10), blocks: 5 },
		{ kind: "spider", box: box(10), blocks: 6 },
	];

	const text = stateText(fairState({ ...fairStateBase, entities, coordinates: { x: 12.34, y: 64, z: -3 } }));

	expect(text).toContain("nearby: pig 3 left, zombie 4 left, sheep 6 left, spider 6 left, 2 more");
	expect(text).toContain("at 12.3 64.0 -3.0 (x y z from the start)");
	expect(stateText(fairState({ ...fairStateBase, entities: [entities[0]!] }))).toContain("nearby: cow 10 right");
	expect(stateText(fairState({ ...fairStateBase, entities: [] }))).not.toContain("nearby");
	expect(stateText(fairState(fairStateBase))).not.toContain("x y z from the start");
});

test("another player is shown with its name in the entities and the state text", () => {
	const entities: SeenEntity[] = [{ kind: "player", box: { left: 700, top: 100, right: 760, bottom: 300 }, blocks: 5, name: "lamo_e5" }];

	const seen = fairState({ ...fairStateBase, entities });

	expect(seen.entities).toEqual([{ kind: "player", blocks: 5, name: "lamo_e5", side: "right", size: "large" }]);
	expect(stateText(seen)).toContain("nearby: player (lamo_e5) 6 right");
});

test("a named dropped item is shown with its name in the entities, and an unnamed one is plain", () => {
	const entities: SeenEntity[] = [
		{ kind: "item", box: { left: 400, top: 300, right: 440, bottom: 340 }, item: "oak_log", blocks: 3 },
		{ kind: "item", box: { left: 100, top: 300, right: 110, bottom: 310 } },
	];

	const seen = fairState({ ...fairStateBase, entities });

	expect(seen.entities).toEqual([
		{ kind: "item", item: "oak_log", blocks: 3, side: "ahead", size: "small" },
		{ kind: "item", side: "left", size: "small" },
	]);
	expect(stateText(seen)).toContain("nearby: item (oak_log) 3 ahead, item left");
});

test("surfaces are placed across and down the frame, sized by their share of the grid, and named in the text", () => {
	const surfaces: VisibleSurface[] = [
		{ name: "grass_block", box: { left: 0, top: 240, right: 854, bottom: 480 }, cells: 200, turn: { yaw: 0, pitch: 30 } },
		{ name: "oak_log", box: { left: 600, top: 150, right: 640, bottom: 250 }, cells: 4, turn: { yaw: 25, pitch: -5 }, blocks: 7 },
	];

	const seen = fairState({ ...fairStateBase, visibleSurfaces: surfaces });

	expect(seen.surfaces).toEqual([
		{ name: "grass_block", side: "ahead", level: "low", size: "large" },
		{ name: "oak_log", side: "right", level: "middle", size: "small", blocks: 7 },
	]);
	expect(stateText(seen)).toContain("surfaces: grass_block ahead low large, oak_log right middle small 7b");
	expect(fairState({ ...fairStateBase, visibleSurfaces: [] }).surfaces).toEqual([]);
	expect(fairState(fairStateBase).surfaces).toBeUndefined();
});

test("the cues are named in one line, each only while drawn", () => {
	const cues: ScreenCues = {
		crack: 4,
		attack: { where: "crosshair", eighths: 5 },
		overlays: ["fire", "water"],
		furnace: { flame: 6 },
		actionBar: "Sleeping through the night",
		title: "Day 3",
	};

	const seen = fairState({ ...fairStateBase, screenCues: cues });
	const nothing: ScreenCues = { overlays: [] };

	expect(seen.cues).toEqual(cues);
	expect(stateText(seen)).toContain('cues: crack stage 4/9; attack bar 5/8 at the crosshair; overlays fire water; furnace flame 6/8; action bar "Sleeping through the night"; title "Day 3"');
	expect(stateText(fairState({ ...fairStateBase, screenCues: nothing }))).not.toContain("cues:");
	expect(stateText(fairState(fairStateBase))).not.toContain("cues:");
	expect(fairState(fairStateBase).cues).toBeUndefined();
});

test("caption rows are copied as drawn, and the text puts the arrow on the side vanilla draws it", () => {
	const subtitles = [{ text: "Zombie groans", cue: "left" as const }, { text: "Water flows" }, { text: "Skeleton rattles", cue: "right" as const }];

	const seen = fairState({ ...fairStateBase, subtitles });

	expect(seen.subtitles).toEqual(subtitles);
	expect(stateText(seen)).toContain("subtitles: < Zombie groans, Water flows, Skeleton rattles >");
	expect(stateText(fairState({ ...fairStateBase, subtitles: [] }))).not.toContain("subtitles");
	expect(fairState(fairStateBase).subtitles).toBeUndefined();
	expect(stateText(fairState(fairStateBase))).not.toContain("subtitles");
});

test("property: over the simulator's states, the state matches the observation and its entities are placed and sized in the frame", () =>
	hegel.testAsync(
		async (tc) => {
			const clock = new VirtualClock(0);
			const world = new World();
			const entities = [{ kind: "skeleton", box: { left: 400, top: 100, right: 460, bottom: 300 }, blocks: 7 }];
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
			expect(dump?.state.entities).toEqual([{ kind: "skeleton", blocks: 7, side: "ahead", size: "large" }]);
			expect(dump?.text).toContain("nearby: skeleton 8 ahead");
			expect(dump?.state.surfaces).toBeUndefined();
			expect(dump?.state.cues).toBeUndefined();
			const surfaces = await clock.until(game.state(["visibleSurfaces"]));
			expect(surfaces?.state.surfaces).toEqual([{ name: "stone", side: "ahead", level: "low", size: "large", blocks: 3 }]);
			expect(surfaces?.state.entities).toBeUndefined();

			sim.stop();
		},
		{ testCases: 15 },
	));
