import { describe, expect, test } from "bun:test";
import { fixed, general, round, sum, fsum } from "../src/python-numbers.ts";
import { askPython, drawCases, knownToPython, PROPERTIES } from "./properties.ts";
import { readVectors } from "./vectors.ts";

const hasPython = Bun.which("python3") !== null;

for (const property of PROPERTIES) {
	describe(property.name, () => {
		test("answers as Python did on the frozen vectors", () => {
			const vectors = readVectors(property.name);
			expect(vectors.map((vector) => property.ours(vector.case))).toEqual(vectors.map((vector) => vector.python));
		});

		test.skipIf(!hasPython)(
			"answers as Python does on drawn cases",
			() => {
				const cases = knownToPython(drawCases(property, 200));
				expect(cases.map(property.ours)).toEqual(askPython(property, cases) ?? []);
			},
			60_000,
		);
	});
}

test("a tie rounds to even, as Python rounds a float's exact value", () => {
	expect([fixed(0.0625, 3), fixed(0.125, 2), fixed(2.5, 0), fixed(-2.5, 0), fixed(0.5, 0)]).toEqual(["0.062", "0.12", "2", "-2", "0"]);
	expect([round(0.125, 2), round(0.375, 2), round(2.675, 2), round(-0.125, 2), round(3.5, 0), round(Number.NaN, 2)]).toEqual([0.12, 0.38, 2.67, -0.12, 4, Number.NaN]);
	expect([general(600), general(123.45), general(1234567), general(0.00001234), general(999999.5)]).toEqual(["600", "123.45", "1.23457e+06", "1.234e-05", "1e+06"]);
});

test("sum compensates and fsum is exact where plain addition loses digits", () => {
	expect(sum([0.1, 0.2, 0.3])).toBe(0.6);
	expect(fsum([1e100, 1, -1e100])).toBe(1);
});
