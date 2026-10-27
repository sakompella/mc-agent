import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { agentVersion, canonical, comparison, Described, digest, parseJson, pythonJson, RunRecord, taskVersion, type Description, type RecordJson } from "../src/run-record.ts";
import { runRecord } from "./fixtures.ts";

const PYTHON_DUMPS = `
import json, sys
for line in sys.stdin:
    value = json.loads(line, parse_int=float)
    print(json.dumps(value))
    print(json.dumps(value, sort_keys=True), flush=True)
`;

const startPython = () => {
	const python = Bun.spawn(["python3", "-c", PYTHON_DUMPS], { stdin: "pipe", stdout: "pipe" });
	const lines = python.stdout.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";

	const readLine = async (): Promise<string> => {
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

	const dumps = async (value: Schema.Json): Promise<string> => {
		python.stdin.write(`${JSON.stringify(value)}\n`);
		await python.stdin.flush();

		return `${await readLine()}\n${await readLine()}`;
	};

	return { dumps, stop: () => python.kill() };
};

const drawNumber = (tc: hegel.TestCase): number => {
	const kind = tc.draw(gs.integers({ minValue: 0, maxValue: 2 }));

	if (kind === 0) return tc.draw(gs.integers({ minValue: Number.MIN_SAFE_INTEGER, maxValue: Number.MAX_SAFE_INTEGER }));

	if (kind === 1) return tc.draw(gs.floats({ minValue: -10, maxValue: 10 })) * 10 ** tc.draw(gs.integers({ minValue: -320, maxValue: 300 })) + 0;

	return tc.draw(gs.floats({ allowNan: false, allowInfinity: false })) + 0;
};

const drawText = (tc: hegel.TestCase, maxSize: number): string =>
	tc.draw(gs.booleans()) ? tc.draw(gs.text({ maxSize })) : tc.draw(gs.text({ maxSize, maxCodepoint: 0x80 }));

const drawJson = (tc: hegel.TestCase, depth: number): Schema.Json => {
	const kind = tc.draw(gs.integers({ minValue: 0, maxValue: depth > 0 ? 5 : 3 }));

	if (kind === 0) return null;

	if (kind === 1) return tc.draw(gs.booleans());

	if (kind === 2) return drawNumber(tc);

	if (kind === 3) return drawText(tc, 12);
	const items = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) }, () => drawJson(tc, depth - 1));

	if (kind === 4) return items;

	return Object.fromEntries(items.map((item) => [drawText(tc, 6), item]));
};

test("pythonJson and canonical write Python's json.dumps text of the value with every number a float", async () => {
	const python = startPython();

	try {
		await hegel.testAsync(
			async (tc) => {
				const value = drawJson(tc, 3);
				expect(`${pythonJson(value)}\n${canonical(value)}`).toBe(await python.dumps(value));
			},
			{ testCases: 500 },
		);
	} finally {
		python.stop();
	}
}, 120_000);

test("numbers, strings and key order match texts Python wrote", () => {
	expect(pythonJson([300, 1e-5, 0.0001, 1e16, 9999999999999998, 0.1, -0, 1.5e300, 5e-324, 123456789.125, NaN, Infinity, -Infinity])).toBe(
		"[300.0, 1e-05, 0.0001, 1e+16, 9999999999999998.0, 0.1, -0.0, 1.5e+300, 5e-324, 123456789.125, NaN, Infinity, -Infinity]",
	);
	const keys = { b: 1, "10": "\u00e9", "9": "\u{1f600}", "\ue000": "\u007f\u0000\n\"\\", "\u{1f600}": [true, null] };
	expect(canonical(keys)).toBe('{"10": "\\u00e9", "9": "\\ud83d\\ude00", "b": 1.0, "\\ue000": "\\u007f\\u0000\\n\\"\\\\", "\\ud83d\\ude00": [true, null]}');
	expect(digest(keys)).toBe("7b5a4865cd0f");
	expect(taskVersion("8f2e1c0a9b7d", "make a crafting table", 300, 0)).toBe("68bd1c1cbbe6");
	expect(taskVersion("8f2e1c0a9b7d", "make a crafting table", 300, 1)).toBe(digest(["8f2e1c0a9b7d", "make a crafting table", 300, 1]));
});

test("an agent version names the commit, the tracked diff and the untracked files, and is null when the code is not known", () => {
	const commit = "23b9090c1d2e3f405162738495a6b7c8d9e0f1a2";
	expect(agentVersion({ commit, dirty: true, diffSha256: "a".repeat(64), untrackedSha256: "b".repeat(64) })).toBe("23b9090c1d2e-dirty-aaaaaaaa-untracked-bbbbbbbb");
	expect(agentVersion({ commit, dirty: false, diffSha256: null, untrackedSha256: null })).toBe("23b9090c1d2e");
	expect(agentVersion({ commit, dirty: true, diffSha256: "a".repeat(64) })).toBeNull();
	expect(agentVersion({ commit: null, dirty: null })).toBeNull();
});

const description: Description = {
	set: "lamo",
	server: { paper: "1.21.10-130", telemetry_plugin: "0.4.0", telemetry_plugin_sha256: "c".repeat(64) },
	client: { machine: "hp", minecraft: "1.21.10", mod: "0.9.0", mod_sha256: "d".repeat(64), renderer: "sodium", frame: { width: 854, height: 480 }, fov: 70 },
	agent: null,
	verifier: "early_game-0123456789ab",
	restoration: { method: "region-clone", region: [-16, 60, -16, 16, 90, 16], world_settings: ["gamerule doDaylightCycle false"] },
	agent_manifest: null,
};

test("runs compare when their descriptions match, whichever manifest was read, and not when a field is unknown", () => {
	expect(comparison(description)).toBe("c3146c1d6243");
	expect(comparison({ ...description, agent_manifest: { path: "agent/records/manifest.json", sha256: "e".repeat(64) } })).toBe(comparison(description));
	expect(comparison({ ...description, set: "lamo_b" })).not.toBe(comparison(description));
	expect(comparison({ ...description, client: { ...description.client, fov: null } })).toBeNull();
	expect(comparison(undefined)).toBeNull();
});

test("a 64-bit world seed reads back exact, and its description compares as Python's does", () => {
	const text = `{"task": {"id": "bench-T4/T4", "name": "T4", "scenario": "bench-T4", "family": "bench", "seed": 7, "scene_digest": "${"e".repeat(64)}", "objective": "pen the cows", "cap_s": 300.0, "version": "0123456789ab"},
		"description": ${JSON.stringify({ ...description, restoration: { method: "world-template", template: { name: "T4", seed: 0, sha256: "e".repeat(64) }, world_settings: [] } }).replace('"seed":0', '"seed": -2215277967692006115')}}`;

	const described = Schema.decodeUnknownSync(Described)(parseJson(text));

	expect(described.description.restoration.template?.seed).toBe(-2215277967692006115n);
	expect(parseJson(text)).toEqual(Schema.encodeSync(Described)(described));
	expect(comparison(described.description)).toBe("75723aec179b");
});

test("a description field this reader does not know still sets runs apart, as in Python", () => {
	const withGpu = Schema.decodeUnknownSync(Described)({ task: { id: "a/b", name: "b", scenario: "a", family: "a", seed: 1, scene_digest: "x", objective: "o", cap_s: 1, version: "v" }, description: { ...description, client: { ...description.client, gpu: "Intel UHD 620" } } });

	expect(comparison(withGpu.description)).toBe("c8f94f80c6a4");
});

test("agent settings from before the knowledge seed was recorded still compare", () => {
	const agent = { image_id: `sha256:${"f".repeat(64)}`, models: { main: "claude/claude-haiku-5-5" }, main_model: "main", tools: { available: ["bash"], disabled: [] }, resources: { timeCapS: 300 }, pause: { maxS: 60 }, switches: { autoRespawn: true, pngLevel: null }, args: [] };

	expect(comparison({ ...description, agent })).toBe("fb39ae94518a");
});

test("counts from the REPL era are not part of the record", () => {
	const usage = { cost_usd: 0, tokens: { input: 1, output: 2, cache_read: 0, cache_write: 0 }, mind_turns: 3, model_calls: { main: 3 }, inputs_applied: 4, inputs_refused: 0, papercuts: 0 };

	const record = {
		schema_version: 1,
		backfilled: false,
		task: { id: "early_game-3/pickaxe", name: "pickaxe", scenario: "early_game-3", family: "early_game", seed: 3, scene_digest: "x", objective: "o", cap_s: 300, version: "v" },
		agent: { name: "programming", label: "", version: null, commit: null, dirty: null, diff_sha256: null, untracked_sha256: null, models: {}, switches: {}, source_frame_size: null, cmd: [], args: [], run_dir: null },
		trial: { run_id: "r", set: "lamo", host: "hp", player: "lamo", run_dir: "/r", started_at: "2026-10-23T21:45:28.000Z", ended_at: "2026-10-23T21:50:28.000Z" },
		files: { jobs: "records/jobs" },
		evaluator_files: ["run.json"],
		outcome: "scored",
		verifier: { rewards: { done: 0 }, end: "time", done: false, time_to_done_s: null, run_s: 300, milestones: {}, deaths: 0 },
		validity: { status: "ok", paused_s: 0, unresumed_wait: false, rate_limited_calls: 0, agent_outcome: "stopped" },
		usage,
		recordings: { server: null, client_frames: null },
	};

	const encoded: RecordJson = Schema.encodeSync(RunRecord)(Schema.decodeUnknownSync(RunRecord)({ ...record, usage: { ...usage, jobs: 2, repl_evaluations: 5 } }));

	expect(encoded).toEqual(record);
});

test("an agent's idle time and last turn are kept when a record is written again", () => {
	const record = runRecord({ runId: "r", agent: "programming" });
	const usage = { cost_usd: 0.5, tokens: { input: 9, output: 1, cache_read: 2, cache_write: 1 }, mind_turns: 3, model_calls: { mind: 3 }, inputs_applied: 2, inputs_refused: 0, papercuts: 0, idle_s: 12.5, last_turn_s: 290.1 };
	const written = Schema.encodeSync(RunRecord)(Schema.decodeUnknownSync(RunRecord)({ ...record, usage }));

	expect(written).toMatchObject({ usage: { idle_s: 12.5, last_turn_s: 290.1 } });
});
