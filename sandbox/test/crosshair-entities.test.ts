import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import { present } from "../../mcsdk/src/present.ts";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Crosshair, parseCrosshair } from "../src/bridge/crosshair.ts";
import { MAX_ENTITIES, parseEntities } from "../src/bridge/entities.ts";

const name = gs.fromRegex("[a-z][a-z0-9_]{0,47}");

const blocks = gs.integers({ minValue: 1, maxValue: 12 });

const crosshairBodies = gs.oneOf<{ name: string | null; blocks?: number; in_reach?: boolean; target_changes?: number }>(
	gs.just({ name: null }),
	gs.composite((tc) => ({
		name: tc.draw(name),
		blocks: tc.draw(gs.optional(blocks)) ?? undefined,
		in_reach: tc.draw(gs.optional(gs.booleans())) ?? undefined,
		target_changes: tc.draw(gs.optional(gs.integers({ minValue: 0 }))) ?? undefined,
	})),
);

type BoxBody = { left: number; top: number; right: number; bottom: number };

const fraction = gs.floats({ minValue: 0, maxValue: 1 });

/** Two edges of a box in order, as fractions of the frame. */
const edges = gs.tuples(fraction, fraction).map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const);

const boxBodies = gs.tuples(edges, edges).map(([[left, right], [top, bottom]]): BoxBody => ({ left, top, right, bottom }));

const entityBodies = gs.record({ kind: name, box: boxBodies });

const entitiesBodies = gs.arrays(entityBodies, { maxSize: MAX_ENTITIES }).map((entities) => ({ entities }));

const frameSizes = gs.record({ width: gs.integers({ minValue: 1, maxValue: 1920 }), height: gs.integers({ minValue: 1, maxValue: 1080 }) });

/** What the parsers get is what came off the wire: JSON, with no key whose value is undefined. */
const wire = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value));

const KEYS = ["name", "blocks", "in_reach", "target_changes", "kind", "box", "left", "top", "right", "bottom", "entities"];

const scalar = gs.oneOf<JsonValue>(gs.just(null), gs.booleans(), gs.integers({ minValue: -20, maxValue: 20 }), gs.floats({ allowNan: false, allowInfinity: false }), gs.text({ maxSize: 20 }), name);

/** Any JSON, nested `depth` deep, whose object keys are often the parsers' own. */
const jsonOf = (depth: number): gs.Generator<JsonValue> => {
	if (depth === 0) return scalar;

	const inner = jsonOf(depth - 1);
	const entries = gs.arrays(gs.tuples(gs.oneOf(gs.sampledFrom(KEYS), gs.text({ maxSize: 8 })), inner), { maxSize: 4 });

	return gs.oneOf<JsonValue>(
		scalar,
		gs.arrays(inner, { maxSize: 4 }),
		entries.map((pairs) => Object.fromEntries(pairs)),
	);
};

const json = jsonOf(3).map(wire);

/** What the agent may read of a target: a game id, and a distance of 1 to 12 blocks or none. */
const readableOnly = (target: { name: string; blocks?: number }): void => {
	expect(target.name).toMatch(/^[a-z][a-z0-9_]*$/u);

	if (target.blocks !== undefined) expect(target.blocks >= 1 && target.blocks <= 12).toBe(true);
};

const notAnId = gs.tuples(name, gs.integers({ minValue: 0, maxValue: 60 }), gs.sampledFrom(["A", " ", ":", "-", "/", "é"])).map(([n, at, odd]) => `${n.slice(0, at)}${odd}${n.slice(at)}`);

const extraKey = gs.tuples(
	gs.text({ minSize: 1 }).filter((k) => !KEYS.includes(k)),
	json,
);

/** The source frame at the default window size. */
const FRAME = { width: 854, height: 480 };

const BAD_NAMES = ["", " stone", "Stone", "stone 4", "x=10", "10 20 30", "-stone", "zombie, 12", "stone\n", "stöne", "minecraft:stone", "4stone", "iron-ore", "a".repeat(49), 5, [], {}];

describe("the crosshair target", () => {
	test("every body the mod can write parses to its name and distance", () => {
		hegel.test((tc) => {
			const body = tc.draw(crosshairBodies);
			const crosshair = parseCrosshair(wire(body)).unwrap("crosshair");
			expect(crosshair).toEqual(
				body.name === null ? { kind: "nothing" } : present({ kind: "target", name: body.name, blocks: body.blocks, inReach: body.in_reach, targetChanges: body.target_changes }),
			);
		});
	});

	test("whatever JSON the parser accepts names a game id and gives a distance of 1 to 12 or none", () => {
		hegel.test((tc) => {
			parseCrosshair(tc.draw(json)).match({ ok: (crosshair) => crosshair.kind === "target" && readableOnly(crosshair), err: () => undefined });
		});
	});

	test("a name that is not a lowercase game id, or a body with a key of its own, is refused", () => {
		hegel.test((tc) => {
			const [key, value] = tc.draw(extraKey);
			expect(parseCrosshair({ name: tc.draw(notAnId) }).isErr()).toBe(true);
			expect(parseCrosshair({ ...tc.draw(crosshairBodies), [key]: value }).isErr()).toBe(true);
		});
	});

	test("the bodies", () => {
		const cases: [JsonValue, Crosshair][] = [
			[
				{ name: "stone", blocks: 4, in_reach: true },
				{ kind: "target", name: "stone", blocks: 4, inReach: true },
			],
			[
				{ name: "stone", blocks: 4 },
				{ kind: "target", name: "stone", blocks: 4 },
			],
			[
				{ name: "zombie", in_reach: false },
				{ kind: "target", name: "zombie", inReach: false },
			],
			[
				{ name: "stone", blocks: 4, in_reach: true, target_changes: 12 },
				{ kind: "target", name: "stone", blocks: 4, inReach: true, targetChanges: 12 },
			],
			[{ name: null }, { kind: "nothing" }],
		];

		for (const [body, parsed] of cases) expect(parseCrosshair(body).unwrap("body")).toEqual(parsed);
	});

	test("a bad name, a distance out of range or not whole, nothing with a distance, an extra key or no name is refused", () => {
		for (const bad of BAD_NAMES) {
			expect(parseCrosshair({ name: bad }).isErr()).toBe(true);
			expect(parseCrosshair({ name: bad, blocks: 3 }).isErr()).toBe(true);
		}

		for (const blocksBad of [0, 13, -1, 4.5, "4", null, 1e9]) expect(parseCrosshair({ name: "stone", blocks: blocksBad }).isErr()).toBe(true);

		const notCrosshairs: JsonValue[] = [
			{ name: null, blocks: 4 },
			{ name: null, target_changes: 4 },
			{ name: "stone", target_changes: 1.5 },
			{ name: "stone", target_changes: -1 },
			{ name: "stone", blocks: 4, x: 1 },
			{ name: "stone", pos: [1, 2, 3] },
			{},
			[],
			null,
			"stone",
			4,
		];

		for (const bad of notCrosshairs) expect(parseCrosshair(bad).isErr()).toBe(true);
	});
});

/** A box of whole pixels inside a frame `size` pixels across on that axis, at least one pixel wide. */
const inFrame = (first: number, last: number, size: number): void => {
	expect(Number.isInteger(first) && Number.isInteger(last)).toBe(true);
	expect(0 <= first && first < last && last <= size).toBe(true);
};

describe("the entities in view", () => {
	test("every body the mod can write parses in order, each box the smallest run of whole pixels that covers it", () => {
		hegel.test((tc) => {
			const body = tc.draw(entitiesBodies);
			const frame = tc.draw(frameSizes);
			const entities = parseEntities(wire(body), frame).unwrap("entities");
			expect(entities.map((e) => e.kind)).toEqual(body.entities.map((e) => e.kind));

			entities.forEach(({ box }, i) => {
				const sent = body.entities[i]!.box;
				inFrame(box.left, box.right, frame.width);
				inFrame(box.top, box.bottom, frame.height);
				expect(box.left <= sent.left * frame.width && sent.right * frame.width <= box.right).toBe(true);
				expect(box.top <= sent.top * frame.height && sent.bottom * frame.height <= box.bottom).toBe(true);
				expect(box.right - box.left).toBeLessThanOrEqual(Math.max(1, Math.ceil((sent.right - sent.left) * frame.width) + 1));
				expect(box.bottom - box.top).toBeLessThanOrEqual(Math.max(1, Math.ceil((sent.bottom - sent.top) * frame.height) + 1));
			});
		});
	});

	test("whatever JSON the parser accepts is game ids and boxes of whole pixels inside the frame", () => {
		hegel.test((tc) => {
			const frame = tc.draw(frameSizes);
			parseEntities(tc.draw(json), frame).match({
				ok: (entities) =>
					entities.forEach((e) => {
						expect(e.kind).toMatch(/^[a-z][a-z0-9_]*$/u);
						inFrame(e.box.left, e.box.right, frame.width);
						inFrame(e.box.top, e.box.bottom, frame.height);
					}),
				err: () => undefined,
			});
		});
	});

	test("an entity's distance is whole blocks from 1 to 12, else the entity is refused, and none reads as null", () => {
		const box = { left: 0.1, top: 0.1, right: 0.4, bottom: 0.5 };

		const base = { kind: "zombie", box };
		const withBlocks = (blocks: JsonValue) => parseEntities({ entities: [{ ...base, blocks }] }, FRAME);

		expect(
			parseEntities({ entities: [base] }, FRAME)
				.unwrap("none")
				.map((entity) => entity.blocks),
		).toEqual([undefined]);
		expect(
			withBlocks(5)
				.unwrap("five")
				.map((entity) => entity.blocks),
		).toEqual([5]);

		for (const bad of [0, 13, 2.5, "5", null]) expect(withBlocks(bad).isErr()).toBe(true);
	});

	test("a kind that is not a lowercase game id, or an entity, box or body with a key of its own, is refused", () => {
		hegel.test((tc) => {
			const entity = tc.draw(entityBodies);
			const [key, value] = tc.draw(extraKey);
			expect(parseEntities({ entities: [{ ...entity, kind: tc.draw(notAnId) }] }, FRAME).isErr()).toBe(true);
			expect(parseEntities({ entities: [{ ...entity, [key]: value }] }, FRAME).isErr()).toBe(true);
			expect(parseEntities({ entities: [{ ...entity, box: { ...entity.box, [key]: value } }] }, FRAME).isErr()).toBe(true);
			expect(parseEntities({ entities: [], [key]: value }, FRAME).isErr()).toBe(true);
		});
	});

	test("a box at an edge or as thin as a point is still a pixel inside the frame", () => {
		const boxOf = (box: BoxBody) => parseEntities({ entities: [{ kind: "cow", box }] }, FRAME).unwrap("box")[0]!.box;
		expect(boxOf({ left: 1, top: 1, right: 1, bottom: 1 })).toEqual({ left: 853, top: 479, right: 854, bottom: 480 });
		expect(boxOf({ left: 0, top: 0, right: 0, bottom: 0 })).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
		expect(boxOf({ left: 0, top: 0, right: 1, bottom: 1 })).toEqual({ left: 0, top: 0, right: 854, bottom: 480 });
		expect(boxOf({ left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 })).toEqual({ left: 427, top: 240, right: 428, bottom: 241 });
	});

	test("a bad kind, a box out of the frame or out of order, a distance under another key or a direction, a ninth entity, an extra key or a bare list is refused", () => {
		const box = { left: 0.2, top: 0.3, right: 0.4, bottom: 0.9 };
		const one = { kind: "zombie", box };
		const bodyOf = (entity: JsonValue): JsonValue => ({ entities: [entity] });

		for (const bad of [...BAD_NAMES, null]) expect(parseEntities(bodyOf({ kind: bad, box }), FRAME).isErr()).toBe(true);

		for (const edge of ["left", "top", "right", "bottom"] as const) {
			for (const value of [-0.1, 1.1, "0.5", null]) expect(parseEntities(bodyOf({ ...one, box: { ...box, [edge]: value } }), FRAME).isErr()).toBe(true);
			const { [edge]: _, ...missing } = box;
			expect(parseEntities(bodyOf({ ...one, box: missing }), FRAME).isErr()).toBe(true);
		}

		expect(parseEntities(bodyOf({ ...one, box: { ...box, left: 0.5 } }), FRAME).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ ...one, box: { ...box, top: 0.95 } }), FRAME).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ ...one, distance: 6 }), FRAME).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ kind: "zombie", across: "left", height: "middle" }), FRAME).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ ...one, id: 17 }), FRAME).isErr()).toBe(true);
		expect(parseEntities({ entities: Array.from({ length: MAX_ENTITIES + 1 }, () => one) }, FRAME).isErr()).toBe(true);
		expect(parseEntities({ entities: Array.from({ length: MAX_ENTITIES }, () => one) }, FRAME).isOk()).toBe(true);
		expect(parseEntities({ entities: [], count: 0 }, FRAME).isErr()).toBe(true);

		const notLists: JsonValue[] = [[one], {}, null, { entities: null }, { entities: one }];

		for (const bad of notLists) expect(parseEntities(bad, FRAME).isErr()).toBe(true);
	});
});
