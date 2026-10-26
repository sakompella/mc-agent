import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { drawRandom, fromState, stateOf } from "../src/draw-random.ts";

test("the step function matches the xoshiro128** 1.1 reference outputs", () => {
	const random = fromState([1, 2, 3, 4]);

	expect(Array.from({ length: 10 }, random.next)).toEqual([11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849, 3729100597, 4258142804]);
});

test("T9b seed 0 draws what the specification's Python check computed", () => {
	const random = drawRandom("T9b", 0);

	expect(Array.from(stateOf("T9b:0"))).toEqual([300156016, 2962870376, 2436964113, 1282709748]);
	expect(Array.from({ length: 4 }, random.next)).toEqual([2228299265, 1473793720, 1052351147, 1338211301]);
	expect(random.float()).toBe(0.5775661742241752);
	expect(Array.from({ length: 5 }, () => random.int(1, 6))).toEqual([1, 1, 3, 3, 5]);
	expect(random.sample([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([9, 2, 8, 0]);
});

const key = gs.tuples(gs.text({ maxSize: 12 }), gs.integers({ minValue: 0, maxValue: 1_000_000 }));

test("a key draws the same sequence every time", () => {
	hegel.test(tc => {
		const [name, seed] = tc.draw(key);
		const bounds = tc.draw(gs.arrays(gs.integers({ minValue: 1, maxValue: 2 ** 32 }), { minSize: 1, maxSize: 20 }));
		const [a, b] = [drawRandom(name, seed), drawRandom(name, seed)];

		expect(bounds.map(n => a.below(n))).toEqual(bounds.map(n => b.below(n)));
	});
});

test("int stays within its ends, both included, and float within [0, 1)", () => {
	hegel.test(tc => {
		const [name, seed] = tc.draw(key);
		const lo = tc.draw(gs.integers({ minValue: -1_000_000, maxValue: 1_000_000 }));
		const hi = lo + tc.draw(gs.integers({ minValue: 0, maxValue: 2 ** 32 - 1 }));
		const random = drawRandom(name, seed);
		const drawn = random.int(lo, hi);
		const float = random.float();

		expect(Number.isInteger(drawn) && drawn >= lo && drawn <= hi).toBe(true);
		expect(float >= 0 && float < 1).toBe(true);
	});
});

test("sample draws distinct items of the list", () => {
	hegel.test(tc => {
		const [name, seed] = tc.draw(key);
		const items = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 40 })) }, (_, index) => index);
		const count = tc.draw(gs.integers({ minValue: 0, maxValue: items.length }));
		const sample = drawRandom(name, seed).sample(items, count);

		expect(sample).toHaveLength(count);
		expect(new Set(sample).size).toBe(count);
		expect(sample.every(item => items.includes(item))).toBe(true);
	});
});


test("shuffle is a copy and agrees with a full sample", () => {
  hegel.test(tc => {
    const [name, seed] = tc.draw(key);
    const items = tc.draw(gs.arrays(gs.integers(), { maxSize: 40 }));
    const before = [...items];
    const shuffled = drawRandom(name, seed).shuffle(items);
    expect(shuffled).toEqual(drawRandom(name, seed).sample(items, items.length));
    expect(shuffled.toSorted((a, b) => a - b)).toEqual(before.toSorted((a, b) => a - b));
    expect(items).toEqual(before);
    expect(shuffled).not.toBe(items);
  });
});

test("pick and uniform honor their bounds", () => {
  hegel.test(tc => {
    const [name, seed] = tc.draw(key);
    const items = tc.draw(gs.arrays(gs.integers(), { minSize: 1, maxSize: 40 }));
    const lo = tc.draw(gs.integers({ minValue: -1_000_000, maxValue: 1_000_000 }));
    const hi = lo + tc.draw(gs.integers({ minValue: 1, maxValue: 1_000_000 }));
    const random = drawRandom(name, seed);
    expect(items).toContain(random.pick(items));
    const value = random.uniform(lo, hi);
    expect(value >= lo && value <= hi).toBe(true);
  });
});

test("below rejects the biased tail and accepts the full 32-bit range", () => {
  const random = fromState([1, 2, 3, 4]);
  expect(random.below(2 ** 32)).toBe(11520);
  expect(random.below(1)).toBe(0);
  expect(random.int(-4, -4)).toBe(-4);
  const rejection = fromState([1, 2, 3, 4]);
  Array.from({ length: 8 }, rejection.next);
  expect(rejection.below(2 ** 31 + 1)).toBe(337829053);
});

test("invalid arguments fail before consuming the stream", () => {
  const random = drawRandom("T4", 7);

  for (const bound of [0, -1, 0.5, NaN, Infinity, 2 ** 32 + 1]) {
    expect(() => random.below(bound)).toThrow(RangeError);
  }

  for (const count of [-1, 0.5, NaN, Infinity, 2]) {
    expect(() => random.sample([0], count)).toThrow(RangeError);
  }

  expect(() => random.pick([])).toThrow(RangeError);
  expect(() => random.int(2, 1)).toThrow(RangeError);
  expect(() => random.int(0.5, 1.5)).toThrow(RangeError);
  expect(() => random.int(0, 2 ** 32)).toThrow(RangeError);
  expect(() => random.uniform(2, 1)).toThrow(RangeError);
  expect(() => drawRandom("T4", 0.5)).toThrow(RangeError);
  expect(() => fromState([0, 0, 0, 0])).toThrow(RangeError);
  expect(random.next()).toBe(drawRandom("T4", 7).next());
});
