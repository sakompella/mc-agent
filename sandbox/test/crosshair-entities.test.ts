import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { CROSSHAIR_LABEL, type Crosshair, parseCrosshair, renderCrosshair } from "../src/bridge/crosshair.ts";
import { ENTITIES_LABEL, MAX_ENTITIES, parseEntities, renderEntities } from "../src/bridge/entities.ts";

const name = gs.fromRegex("[A-Za-z][A-Za-z '-]{0,47}");

const blocks = gs.integers({ minValue: 1, maxValue: 12 });

const crosshairBodies = gs.oneOf<{ name: string | null; blocks?: number }>(gs.just({ name: null }), name.map((n) => ({ name: n })), gs.record({ name, blocks }));

type EntityBody = { kind: string; across: string; height: string; blocks?: number };

const place = { kind: name, across: gs.sampledFrom(["far left", "left", "centre", "right", "far right"]), height: gs.sampledFrom(["high", "middle", "low"]) };

/** An entity as the mod writes it: the distance is left out, not null, when it is past 12 blocks. */
const entityBodies = gs.oneOf<EntityBody>(gs.record(place), gs.record({ ...place, blocks }));

const entitiesBodies = gs.arrays(entityBodies, { maxSize: MAX_ENTITIES }).map((entities) => ({ entities }));

/** What the parsers get is what came off the wire: JSON, with no key whose value is undefined. */
const wire = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value));

const KEYS = ["name", "blocks", "kind", "across", "height", "entities"];

const scalar = gs.oneOf<JsonValue>(gs.just(null), gs.booleans(), gs.integers({ minValue: -20, maxValue: 20 }), gs.floats({ allowNan: false, allowInfinity: false }), gs.text({ maxSize: 20 }), name);

/** Any JSON, nested `depth` deep, whose object keys are often the parsers' own. */
const jsonOf = (depth: number): gs.Generator<JsonValue> => {
	if (depth === 0) return scalar;

	const inner = jsonOf(depth - 1);
	const entries = gs.arrays(gs.tuples(gs.oneOf(gs.sampledFrom(KEYS), gs.text({ maxSize: 8 })), inner), { maxSize: 4 });

	return gs.oneOf<JsonValue>(scalar, gs.arrays(inner, { maxSize: 4 }), entries.map((pairs) => Object.fromEntries(pairs)));
};

const json = jsonOf(3).map(wire);

/** The numbers in a text, once the distances are taken out. Only distances may carry a digit, and only 1 to 12. */
const strayDigits = (text: string): string => text.replace(/\b\d+ blocks?\b/gu, "");

const distances = (text: string): number[] => [...text.matchAll(/\b(\d+) blocks?\b/gu)].map((m) => Number(m[1]));

const readableOnly = (text: string): void => {
	expect(strayDigits(text)).not.toMatch(/\d/u);

	for (const n of distances(text)) expect(n >= 1 && n <= 12).toBe(true);
};

const withDigit = gs.tuples(name, gs.integers({ minValue: 0, maxValue: 60 }), gs.integers({ minValue: 0, maxValue: 9 })).map(([n, at, digit]) => `${n.slice(0, at)}${digit}${n.slice(at)}`);

const extraKey = gs.tuples(gs.text({ minSize: 1 }).filter((k) => !KEYS.includes(k)), json);

const BAD_NAMES = ["", " Stone", "Stone4", "Stone 4", "x=10", "10 20 30", "-Stone", "Zombie, 12", "Stone\n", "Stöne", "a".repeat(49), 5, [], {}];

describe("the crosshair target", () => {
	test("every body the mod can write parses and renders with no digit but the distance", () => {
		hegel.test((tc) => {
			const crosshair = parseCrosshair(tc.draw(crosshairBodies)).unwrap("crosshair");
			readableOnly(renderCrosshair(crosshair));
		});
	});

	test("whatever JSON the parser accepts renders with no digit but the distance", () => {
		hegel.test((tc) => {
			parseCrosshair(tc.draw(json)).match({ ok: (crosshair) => readableOnly(renderCrosshair(crosshair)), err: () => undefined });
		});
	});

	test("a name with a digit in it, or a body with a key of its own, is refused", () => {
		hegel.test((tc) => {
			const [key, value] = tc.draw(extraKey);
			expect(parseCrosshair({ name: tc.draw(withDigit) }).isErr()).toBe(true);
			expect(parseCrosshair({ ...tc.draw(crosshairBodies), [key]: value }).isErr()).toBe(true);
		});
	});

	test("the three bodies and their text", () => {
		const cases: [JsonValue, Crosshair, string][] = [
			[{ name: "Stone", blocks: 4 }, { kind: "target", name: "Stone", blocks: 4 }, "Stone, about 4 blocks away"],
			[{ name: "Stone", blocks: 1 }, { kind: "target", name: "Stone", blocks: 1 }, "Stone, about 1 block away"],
			[{ name: "Zombie" }, { kind: "target", name: "Zombie", blocks: null }, "Zombie, more than 12 blocks away"],
			[{ name: null }, { kind: "nothing" }, "nothing"],
		];

		for (const [body, parsed, text] of cases) {
			expect(parseCrosshair(body).unwrap("body")).toEqual(parsed);
			expect(renderCrosshair(parsed)).toBe(text);
		}

		expect(CROSSHAIR_LABEL).toBe("Crosshair: ");
	});

	test("a bad name, a distance out of range or not whole, nothing with a distance, an extra key or no name is refused", () => {
		for (const bad of BAD_NAMES) {
			expect(parseCrosshair({ name: bad }).isErr()).toBe(true);
			expect(parseCrosshair({ name: bad, blocks: 3 }).isErr()).toBe(true);
		}

		for (const blocksBad of [0, 13, -1, 4.5, "4", null, 1e9]) expect(parseCrosshair({ name: "Stone", blocks: blocksBad }).isErr()).toBe(true);

		const notCrosshairs: JsonValue[] = [{ name: null, blocks: 4 }, { name: "Stone", blocks: 4, x: 1 }, { name: "Stone", pos: [1, 2, 3] }, {}, [], null, "Stone", 4];

		for (const bad of notCrosshairs) expect(parseCrosshair(bad).isErr()).toBe(true);
	});
});

describe("the entities in view", () => {
	test("every body the mod can write parses, keeps its order, and renders with no digit but the distances", () => {
		hegel.test((tc) => {
			const body = tc.draw(entitiesBodies);
			const entities = parseEntities(wire(body)).unwrap("entities");
			expect(entities.map((e) => e.kind)).toEqual(body.entities.map((e) => e.kind));
			const text = renderEntities(entities);
			readableOnly(text);
			expect(distances(text)).toEqual(body.entities.map((e) => e.blocks ?? 12));
		});
	});

	test("whatever JSON the parser accepts renders with no digit but the distances", () => {
		hegel.test((tc) => {
			parseEntities(tc.draw(json)).match({ ok: (entities) => readableOnly(renderEntities(entities)), err: () => undefined });
		});
	});

	test("a kind with a digit in it, or an entity or a body with a key of its own, is refused", () => {
		hegel.test((tc) => {
			const entity = tc.draw(entityBodies);
			const [key, value] = tc.draw(extraKey);
			expect(parseEntities({ entities: [{ ...entity, kind: tc.draw(withDigit) }] }).isErr()).toBe(true);
			expect(parseEntities({ entities: [{ ...entity, [key]: value }] }).isErr()).toBe(true);
			expect(parseEntities({ entities: [], [key]: value }).isErr()).toBe(true);
		});
	});

	test("the text a model reads", () => {
		const body: JsonValue = { entities: [{ kind: "Zombie", across: "left", height: "middle", blocks: 6 }, { kind: "Cow", across: "far right", height: "low" }] };
		expect(renderEntities(parseEntities(body).unwrap("body"))).toBe("Zombie left middle, about 6 blocks away; Cow far right low, more than 12 blocks away");
		expect(renderEntities(parseEntities({ entities: [] }).unwrap("none"))).toBe("none");
		expect(ENTITIES_LABEL).toBe("Entities in view: ");
	});

	test("a bad kind, a place off the screen, a distance out of range, a ninth entity, an extra key or a bare list is refused", () => {
		const one = { kind: "Zombie", across: "left", height: "middle", blocks: 6 };
		const bodyOf = (entity: JsonValue): JsonValue => ({ entities: [entity] });

		for (const bad of [...BAD_NAMES, null]) expect(parseEntities(bodyOf({ kind: bad, across: "left", height: "middle" })).isErr()).toBe(true);

		for (const across of ["", "Left", "far", "middle", "centre left", 2]) expect(parseEntities(bodyOf({ ...one, across })).isErr()).toBe(true);

		for (const height of ["", "High", "top", "left", 1]) expect(parseEntities(bodyOf({ ...one, height })).isErr()).toBe(true);

		for (const b of [0, 13, 5.5, "5", null]) expect(parseEntities(bodyOf({ ...one, blocks: b })).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ kind: "Zombie", across: "left" })).isErr()).toBe(true);
		expect(parseEntities(bodyOf({ ...one, id: 17 })).isErr()).toBe(true);
		expect(parseEntities({ entities: Array.from({ length: MAX_ENTITIES + 1 }, () => one) }).isErr()).toBe(true);
		expect(parseEntities({ entities: Array.from({ length: MAX_ENTITIES }, () => one) }).isOk()).toBe(true);
		expect(parseEntities({ entities: [], count: 0 }).isErr()).toBe(true);

		const notLists: JsonValue[] = [[one], {}, null, { entities: null }, { entities: one }];

		for (const bad of notLists) expect(parseEntities(bad).isErr()).toBe(true);
	});
});
