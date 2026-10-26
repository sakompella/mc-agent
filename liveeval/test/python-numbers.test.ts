import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { fixed, fmean, fsum, general, median, round, sum } from "../src/python-numbers.ts";

const PYTHON = `
import json, math, statistics, sys
for line in sys.stdin:
    values = json.loads(line, parse_int=float)
    x = values[0]
    print(json.dumps([f"{x:.0f}", f"{x:.1f}", f"{x:.3f}", f"{x:g}", repr(round(x, 3)), repr(sum(values)), repr(math.fsum(values)), repr(statistics.fmean(values)), repr(statistics.median(values))]), flush=True)
`;

const startPython = () => {
	const python = Bun.spawn(["python3", "-c", PYTHON], { stdin: "pipe", stdout: "pipe" });
	const lines = python.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";

	const ask = async (values: ReadonlyArray<number>): Promise<string> => {
		python.stdin.write(`${JSON.stringify(values)}\n`);
		await python.stdin.flush();

		while (!buffered.includes("\n")) {
			const chunk = await lines.read();

			if (chunk.done) throw new Error("python3 exited: the property needs python3 on PATH, as nix develop gives");
			buffered += chunk.value;
		}

		const end = buffered.indexOf("\n");
		const line = buffered.slice(0, end);
		buffered = buffered.slice(end + 1);

		return line;
	};

	return { ask, stop: () => python.kill() };
};

const drawNumber = (tc: hegel.TestCase): number => {
	const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 3 }));

	if (kind === 0) return tc.draw(gs.integers({ minValue: -100000, maxValue: 100000 })) / 2 ** tc.draw(gs.integers({ minValue: 0, maxValue: 12 }));

	if (kind === 1) return tc.draw(gs.floats({ minValue: -2000, maxValue: 2000 }));

	if (kind === 2) return tc.draw(gs.floats({ minValue: -10, maxValue: 10 })) * 10 ** tc.draw(gs.integers({ minValue: -8, maxValue: 12 }));

	return tc.draw(gs.floats({ minValue: -1e15, maxValue: 1e15 }));
};

test("formatting, rounding, sums and means match Python's on the same floats", async () => {
	const python = startPython();

	try {
		await hegel.testAsync(
			async (tc) => {
				const values = Array.from({ length: tc.draw(gs.integers({ minValue: 1, maxValue: 6 })) }, () => drawNumber(tc) + 0);
				const [x = 0] = values;
				const ours = [fixed(x, 0), fixed(x, 1), fixed(x, 3), general(x), String(round(x, 3)), String(sum(values)), String(fsum(values)), String(fmean(values)), String(median(values))];
				const [f0, f1, f3, g, rounded, total, exact, mean, middle] = JSON.parse(await python.ask(values));
				expect(ours).toEqual([f0, f1, f3, g, String(Number(rounded)), String(Number(total)), String(Number(exact)), String(Number(mean)), String(Number(middle))]);
			},
			{ testCases: 500 },
		);
	} finally {
		python.stop();
	}
}, 120_000);

test("a tie rounds to even, as Python rounds a float's exact value", () => {
	expect([fixed(0.0625, 3), fixed(0.125, 2), fixed(2.5, 0), fixed(-2.5, 0), fixed(0.5, 0)]).toEqual(["0.062", "0.12", "2", "-2", "0"]);
	expect([fixed(1 / 8 * 100, 0), fixed(0.1 + 0.2, 1), round(1.0005, 3)]).toEqual(["12", "0.3", 1.0]);
	expect([general(600), general(1800.0), general(123.45), general(1234567), general(0.0001), general(0.00001234), general(999999.5)]).toEqual(["600", "1800", "123.45", "1.23457e+06", "0.0001", "1.234e-05", "1e+06"]);
});

test("sum compensates and fsum is exact where plain addition loses digits", () => {
	expect(sum([0.1, 0.2, 0.3])).toBe(0.6);
	expect(fsum([1e100, 1, -1e100])).toBe(1);
	expect(0.1 + 0.2 + 0.3).not.toBe(0.6);
});
