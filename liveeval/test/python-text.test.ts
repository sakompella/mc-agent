import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { jsonText } from "../src/harbor-export.ts";
import { byText } from "../src/run-record.ts";

type Strings = ReadonlyArray<string | Readonly<Record<string, string>>>;

/** Runs `script` under python3 with `input` as JSON on stdin and returns what it prints, a JSON array. */
const python = (script: string, input: Strings): string => {
	const run = Bun.spawnSync(["python3", "-c", script], { stdin: new TextEncoder().encode(JSON.stringify(input)), env: { ...process.env, PYTHONUTF8: "1" } });

	if (run.exitCode !== 0) throw new Error(`python3 failed (the property needs python3 on PATH, as nix develop gives): ${run.stderr.toString()}`);

	return run.stdout.toString();
};

const characters = gs.sampledFrom(["a", "z", "\x7f", "\x1f", "\u0080", "\u00e9", "\ud7ff", "\ue000", "\uffff", "\u{10000}", "\u{1f600}", '"', "\\", "\n", " "]);

const text = gs.arrays(characters, { maxSize: 6 }).map((parts) => parts.join(""));

test("byText orders strings as Python's sort does, by code point", () => {
	hegel.test((tc) => {
		const left = tc.draw(text);
		const right = tc.draw(text);

		const [expected]: [number] = JSON.parse(python("import json, sys\nleft, right = json.load(sys.stdin)\nprint(json.dumps([(left > right) - (left < right)]))", [left, right]));

		expect(Math.sign(byText(left, right))).toBe(expected);
	});
}, 60_000);

test("jsonText writes strings as Python's json.dumps(indent=2) does: every character outside printable ASCII escaped", () => {
	hegel.test((tc) => {
		const value = [tc.draw(text), { [tc.draw(text)]: tc.draw(text) }];

		const [expected]: [string] = JSON.parse(python("import json, sys\nprint(json.dumps([json.dumps(json.load(sys.stdin), indent=2) + '\\n']))", value));

		expect(jsonText(value)).toBe(expected);
	});
}, 60_000);
