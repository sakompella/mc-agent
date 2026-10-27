import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { diff, isFields, type Json } from "../src/compare/diff.ts";

const draw = (tc: hegel.TestCase, depth: number): Json => {
	const kind = tc.draw(gs.integers({ minValue: 0, maxValue: depth === 0 ? 3 : 5 }));

	switch (kind) {
		case 0:
			return null;
		case 1:
			return tc.draw(gs.booleans());
		case 2:
			return tc.draw(gs.integers({ minValue: -1000, maxValue: 1000 }));
		case 3:
			return tc.draw(gs.text({ maxSize: 6 }));
		case 4:
			return tc.draw(gs.integers({ minValue: 0, maxValue: 3 })) === 0 ? [] : [draw(tc, depth - 1), draw(tc, depth - 1)];
		default:
			return Object.fromEntries(tc.draw(gs.arrays(gs.text({ maxSize: 3 }), { maxSize: 3 })).map((key) => [key, draw(tc, depth - 1)]));
	}
};

const sorted = (value: Json): Json => {
	if (Array.isArray(value)) return value.map(sorted);

	if (isFields(value))
		return Object.fromEntries(
			Object.entries(value)
				.toSorted(([left], [right]) => left.localeCompare(right))
				.map(([key, item]) => [key, sorted(item)]),
		);

	return value;
};

const reversed = (value: Json): Json => {
	if (Array.isArray(value)) return value.map(reversed);

	if (isFields(value))
		return Object.fromEntries(
			Object.entries(value)
				.toReversed()
				.map(([key, item]) => [key, reversed(item)]),
		);

	return value;
};

test("two values differ exactly when they are not the same value up to key order", () => {
	hegel.test((tc) => {
		const [left, right] = [draw(tc, 3), draw(tc, 3)];
		expect(diff(left, reversed(left), "#", false)).toEqual([]);
		expect(diff(left, right, "#", false).length === 0).toBe(JSON.stringify(sorted(left)) === JSON.stringify(sorted(right)));
	});
});

test("swapping the values swaps old and new, and nothing else", () => {
	hegel.test((tc) => {
		const [left, right] = [draw(tc, 3), draw(tc, 3)];
		const swapped = diff(right, left, "#", false).map((delta) => ({ path: delta.path, old: delta.new, new: delta.old }));
		expect(swapped).toEqual([...diff(left, right, "#", false)]);
	});
});

test("a key with a slash is not a nested key", () => {
	expect(diff({ "a/b": 1 }, { a: { b: 1 } }, "#", false).length).toBeGreaterThan(0);
});

test("masked times hide only string values of at keys", () => {
	expect(diff({ at: "2026-01-01T00:00:00Z" }, { at: "2026-02-02T00:00:00Z" }, "#", true)).toEqual([]);
	expect(diff({ at: 1 }, { at: 2 }, "#", true).length).toBe(1);
});
