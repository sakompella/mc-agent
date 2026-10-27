import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { FilterInvalid, isoDate } from "../../src/server/tracks.ts";

const pad = (value: number, width: number): string => String(value).padStart(width, "0");

/** Dates in every form `date.fromisoformat` reads, near and past the edges of each field, dashed, undashed or mixed. */
const nearDates = gs.composite((tc) => {
	const year = pad(tc.draw(gs.sampledFrom([0, 1, 2, 99, 1900, 2000, 2020, 2024, 2026, 2027, 9998, 9999])), 4);
	const dash = (): string => tc.draw(gs.sampledFrom(["-", "", "x"]));

	if (tc.draw(gs.booleans())) return `${year}${dash()}W${pad(tc.draw(gs.integers({ minValue: 0, maxValue: 54 })), 2)}${tc.draw(gs.sampledFrom(["", "-1", "1", "-7", "7", "0", "8", "-", "123"]))}`;

	return `${year}${dash()}${pad(tc.draw(gs.integers({ minValue: 0, maxValue: 13 })), 2)}${dash()}${pad(tc.draw(gs.integers({ minValue: 0, maxValue: 32 })), 2)}${tc.draw(gs.sampledFrom(["", "1", "12"]))}`;
});

const anything = gs.text({ alphabet: "0123456789-W x", minSize: 5, maxSize: 11 });

const ours = (text: string): string => {
	try {
		return isoDate(text);
	} catch (error) {
		return error instanceof FilterInvalid ? `error: ${error.message}` : `threw: ${String(error)}`;
	}
};

test.skipIf(Bun.which("python3") === null)("a date reads as Python 3.14's date.fromisoformat reads it, or is refused with its message", () => {
	const texts: Array<string> = [];
	hegel.test(
		(tc) => {
			texts.push(tc.draw(gs.oneOf(nearDates, anything)));
		},
		{ testCases: 400 },
	);

	const program =
		"import sys, json, datetime\nfor text in json.load(sys.stdin):\n    try:\n        print(json.dumps(datetime.date.fromisoformat(text).isoformat()))\n    except ValueError as e:\n        print(json.dumps(f'error: {e}'))";

	const python = Bun.spawnSync(["python3", "-c", program], { stdin: new TextEncoder().encode(JSON.stringify(texts)) });

	const theirs = new TextDecoder()
		.decode(python.stdout)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

	expect(theirs).toEqual(texts.map(ours));
});
