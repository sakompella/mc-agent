import { afterEach, describe, expect, test } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import type { Message } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { CROSSHAIR_LABEL, type Crosshair, parseCrosshair, renderCrosshair } from "../src/crosshair.ts";
import { ENTITIES_LABEL, type Entities, MAX_ENTITIES, parseEntities, renderEntities } from "../src/entities.ts";
import { PICTURE_NOTE_LABELS, type PictureReads, pictureNotes } from "../src/picture-notes.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { stateText } from "../src/policy/decider.ts";
import { Harness } from "../src/sim/harness.ts";
import { limitImages } from "../src/tools.ts";
import { pictures } from "./support.ts";

const name = fc.stringMatching(/^[A-Za-z][A-Za-z '-]{0,47}$/);

const blocks = fc.integer({ min: 1, max: 12 });

const crosshairBodies = fc.oneof(
	fc.constant({ name: null }),
	name.map((n) => ({ name: n })),
	fc.record({ name, blocks }),
);

const place = { kind: name, across: fc.constantFrom("far left", "left", "centre", "right", "far right"), height: fc.constantFrom("high", "middle", "low") };

/** An entity as the mod writes it: the distance is left out, not null, when it is past 12 blocks. */
const entityBodies = fc.oneof(fc.record(place), fc.record({ ...place, blocks }));

const entitiesBodies = fc.array(entityBodies, { maxLength: MAX_ENTITIES }).map((entities) => ({ entities }));

/** What the parsers get is what came off the wire: JSON, with no key whose value is undefined. */
const wire = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value));

const json: fc.Arbitrary<JsonValue> = fc.jsonValue().map((value) => JSON.parse(JSON.stringify(value)));

/** The numbers in a text, once the distances are taken out. Only distances may carry a digit, and only 1 to 12. */
const strayDigits = (text: string): string => text.replace(/\b\d+ blocks?\b/gu, "");

const distances = (text: string): number[] => [...text.matchAll(/\b(\d+) blocks?\b/gu)].map((m) => Number(m[1]));

const readableOnly = (text: string): void => {
	expect(strayDigits(text)).not.toMatch(/\d/u);

	for (const n of distances(text)) expect(n >= 1 && n <= 12).toBe(true);
};

const withDigit = fc.tuple(name, fc.nat(60), fc.integer({ min: 0, max: 9 })).map(([n, at, digit]) => `${n.slice(0, at)}${digit}${n.slice(at)}`);

const extraKey = fc.tuple(fc.string({ minLength: 1 }).filter((k) => !["name", "blocks", "kind", "across", "height", "entities"].includes(k)), json);

const BAD_NAMES = ["", " Stone", "Stone4", "Stone 4", "x=10", "10 20 30", "-Stone", "Zombie, 12", "Stone\n", "Stöne", "a".repeat(49), 5, [], {}];

describe("the crosshair target", () => {
	test("every body the mod can write parses and renders with no digit but the distance", () => {
		fc.assert(
			fc.property(crosshairBodies, (body) => {
				const crosshair = parseCrosshair(body).unwrap("crosshair");
				readableOnly(renderCrosshair(crosshair));
			}),
		);
	});

	test("whatever JSON the parser accepts renders with no digit but the distance", () => {
		fc.assert(
			fc.property(json, (raw) => {
				parseCrosshair(raw).match({ ok: (crosshair) => readableOnly(renderCrosshair(crosshair)), err: () => undefined });
			}),
		);
	});

	test("a name with a digit in it, or a body with a key of its own, is refused", () => {
		fc.assert(
			fc.property(crosshairBodies, withDigit, extraKey, (body, digit, [key, value]) => {
				expect(parseCrosshair({ name: digit }).isErr()).toBe(true);
				expect(parseCrosshair({ ...body, [key]: value }).isErr()).toBe(true);
			}),
		);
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
		fc.assert(
			fc.property(entitiesBodies, (body) => {
				const entities = parseEntities(wire(body)).unwrap("entities");
				expect(entities.map((e) => e.kind)).toEqual(body.entities.map((e) => e.kind));
				const text = renderEntities(entities);
				readableOnly(text);
				expect(distances(text)).toEqual(body.entities.map((e) => ("blocks" in e ? e.blocks : 12)));
			}),
		);
	});

	test("whatever JSON the parser accepts renders with no digit but the distances", () => {
		fc.assert(
			fc.property(json, (raw) => {
				parseEntities(raw).match({ ok: (entities) => readableOnly(renderEntities(entities)), err: () => undefined });
			}),
		);
	});

	test("a kind with a digit in it, or an entity or a body with a key of its own, is refused", () => {
		fc.assert(
			fc.property(entityBodies, withDigit, extraKey, (entity, digit, [key, value]) => {
				expect(parseEntities({ entities: [{ ...entity, kind: digit }] }).isErr()).toBe(true);
				expect(parseEntities({ entities: [{ ...entity, [key]: value }] }).isErr()).toBe(true);
				expect(parseEntities({ entities: [], [key]: value }).isErr()).toBe(true);
			}),
		);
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

const AIMED: Crosshair = { kind: "target", name: "Stone", blocks: 4 };

const IN_VIEW: Entities = [
	{ kind: "Zombie", across: "left", height: "middle", blocks: 6 },
	{ kind: "Cow", across: "far right", height: "low", blocks: null },
];

const userBlocks = (request: readonly Message[]) => request.flatMap((m) => (m.role === "user" && Array.isArray(m.content) ? [m.content] : []));

const isNote = (block: ReturnType<typeof userBlocks>[number][number] | undefined) => block?.type === "text" && PICTURE_NOTE_LABELS.some((label) => block.text.startsWith(label));

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

describe("a run with --crosshair or --entities on", () => {
	test("the main model reads each switched-on block right after its picture, with no digit but the distances; a switch that is off gives none", async () => {
		const cases = [
			{ sim: { crosshair: AIMED }, shown: [`${CROSSHAIR_LABEL}${renderCrosshair(AIMED)}`] },
			{ sim: { entities: IN_VIEW }, shown: [`${ENTITIES_LABEL}${renderEntities(IN_VIEW)}`] },
			{ sim: { crosshair: AIMED, entities: IN_VIEW }, shown: [`${CROSSHAIR_LABEL}${renderCrosshair(AIMED)}`, `${ENTITIES_LABEL}${renderEntities(IN_VIEW)}`] },
		];

		for (const { sim, shown } of cases) {
			const h = await Harness.create({ sim });
			open.push(h);
			await h.start();
			await h.run(30_000);
			const pictured = h.agent.requests.flatMap(userBlocks).filter((blocks) => blocks.some((b) => b.type === "image"));
			expect(pictured.length).toBeGreaterThan(0);

			for (const blocks of pictured) {
				const after = blocks.slice(blocks.findIndex((b) => b.type === "image") + 1);
				expect(after).toEqual(shown.map((text) => ({ type: "text", text })));

				for (const note of after) readableOnly(note.type === "text" ? note.text : "");
			}
		}
	});

	test("the movement controller gets them as fields of its state, and none when the switch is off", async () => {
		const h = await Harness.create({ sim: { crosshair: AIMED, entities: IN_VIEW } });
		open.push(h);
		await h.start();
		await h.run(30_000);
		expect(h.movement.packets.length).toBeGreaterThan(0);

		for (const packet of h.movement.packets) {
			expect(packet).toMatchObject({ heightGrid: null, crosshair: renderCrosshair(AIMED), entities: renderEntities(IN_VIEW) });
			const state = controlContext(packet, new Uint8Array()).state;
			expect(state).toMatchObject({ crosshair: renderCrosshair(AIMED), entities_in_view: renderEntities(IN_VIEW) });
			expect(Object.keys(state)).not.toContain("height_grid");
			expect(stateText(state)).toEndWith(`Crosshair: ${renderCrosshair(AIMED)}\nEntities in view: ${renderEntities(IN_VIEW)}`);
		}

		const off = await Harness.create({});
		open.push(off);
		await off.start();
		await off.run(30_000);

		for (const packet of off.movement.packets) expect(Object.keys(controlContext(packet, new Uint8Array()).state)).not.toEqual(expect.arrayContaining(["crosshair"]));
	});
});

describe("the notes beside a picture", () => {
	const reads = fc.record({ heightGrid: fc.constant(null), crosshair: fc.option(crosshairBodies.map((body) => parseCrosshair(body).unwrap("crosshair")), { nil: null }), entities: fc.option(entitiesBodies.map((body) => parseEntities(wire(body)).unwrap("entities")), { nil: null }) });

	test("a read that is null gives no block; the others come in a fixed order, each readable with no digit but the distances", () => {
		fc.assert(
			fc.property(reads, (read) => {
				const labels: string[] = [...(read.crosshair === null ? [] : [CROSSHAIR_LABEL]), ...(read.entities === null ? [] : [ENTITIES_LABEL])];
				const notes = pictureNotes(read);
				expect(notes.map((note) => labels.find((label) => note.startsWith(label)))).toEqual(labels);

				for (const [i, note] of notes.entries()) readableOnly(note.slice(labels[i]?.length));
			}),
		);
	});

	test("they stay exactly as long as the picture they came with", () => {
		const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };

		const message = (read: PictureReads, n: number): Message => ({
			role: "user",
			content: [{ type: "text", text: `event ${n}` }, image, ...pictureNotes(read).map((text) => ({ type: "text" as const, text }))],
			timestamp: n,
		});

		fc.assert(
			fc.property(fc.array(reads, { minLength: 1, maxLength: 12 }), fc.integer({ min: 0, max: 6 }), (all, keep) => {
				const limited = limitImages(all.map(message), keep);
				expect(pictures(limited)).toBe(Math.min(all.length, keep));

				for (const [i, read] of all.entries()) {
					const content = limited[i]?.role === "user" && Array.isArray(limited[i]?.content) ? limited[i].content : [];
					const kept = content.some((b) => b.type === "image");
					expect(content.filter(isNote)).toHaveLength(kept ? pictureNotes(read).length : 0);
				}
			}),
		);
	});
});

describe("a long session with --crosshair and --entities on", () => {
	const SMALL = { contextWindow: 12_000, softFraction: 0.5, reserveTokens: 1200, keepRecentTokens: 900, backgroundTokens: 0, minIntervalMs: 15_000, keepImages: 2 };

	test("their blocks leave the conversation with their pictures, so requests stay bounded", async () => {
		const h = await Harness.create({ compaction: SMALL, sim: { crosshair: AIMED, entities: IN_VIEW } });
		open.push(h);
		await h.start();
		await h.run(20 * 60_000);
		const requests = h.agent.requests;
		expect(requests.length).toBeGreaterThan(100);

		for (const request of requests) {
			const blocks = userBlocks(request);
			const noted = blocks.flatMap((b) => b.filter(isNote)).length;
			const afterPicture = blocks.flatMap((b) => b.filter((block, i) => isNote(block) && (b[i - 1]?.type === "image" || isNote(b[i - 1])))).length;
			expect(noted).toBe(afterPicture);
			expect(noted).toBeLessThanOrEqual(2 * pictures(request));
			expect(pictures(request)).toBeLessThanOrEqual(SMALL.keepImages);
		}

		const sizes = requests.map((request) => JSON.stringify(request).length);
		const half = Math.floor(sizes.length / 2);
		expect(Math.max(...sizes.slice(half))).toBeLessThanOrEqual(1.5 * Math.max(...sizes.slice(0, half)));
	}, 60_000);
});
