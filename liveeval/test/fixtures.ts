import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Predicate } from "effect";
import { pythonFloat } from "@lamo/core/python-numbers";
import type { Manifest } from "../../sandbox/src/records.ts";
import { taskVersion, type Description, type RecordJson } from "../src/run-record.ts";

type Json = RecordJson;

export interface Fields {
	readonly [key: string]: Json;
}

const asFields = (value: Json | undefined): Fields => (value !== null && value !== undefined && !Array.isArray(value) && Predicate.isObject(value) ? value : {});

export const description = (changes: { readonly set?: string; readonly paper?: string | null; readonly agent?: Fields | null } = {}): Description => ({
	set: changes.set ?? "lamo",
	server: { paper: changes.paper === undefined ? "1.21.10-130" : changes.paper, telemetry_plugin: "0.4.0", telemetry_plugin_sha256: "c".repeat(64) },
	client: { machine: "hp", minecraft: "1.21.10", mod: "0.9.0", mod_sha256: "d".repeat(64), renderer: "sodium", frame: { width: 854, height: 480 }, fov: 70, gamma: 1 },
	agent:
		changes.agent === null
			? null
			: {
					image_id: "sha256:abc",
					models: { main: "claude/claude-opus-5-5" },
					main_model: "main",
					tools: { available: ["bash", "edit"], disabled: [] },
					resources: { maxSpendUsd: 5 },
					pause: { maxPauseMs: 900000 },
					switches: { heightGrid: false },
					knowledge: { seedSha256: null },
					args: [],
					...changes.agent,
				},
	verifier: "early_game-0123456789ab",
	restoration: { method: "region-clone", region: [-16, 60, -16, 16, 90, 16], world_settings: ["time set noon"] },
	agent_manifest: null,
});

export interface Attempt {
	readonly runId: string;
	readonly task?: string;
	readonly family?: string;
	readonly capS?: number;
	readonly startedAt?: string;
	readonly doneS?: number | null;
	readonly status?: string;
	readonly agent?: "programming" | "human";
	readonly version?: string | null;
	readonly label?: string;
	readonly description?: Description | null;
	readonly rewards?: Readonly<Record<string, number>>;
	readonly failure?: { readonly type: string; readonly message: string };
	readonly code?: Fields;
	/** Fields to put into a section of the record, as `{ validity: { status: "x" } }`. */
	readonly sections?: Readonly<Record<string, Fields>>;
}

/** A run record as `liveeval` writes it: scored, or failed when `failure` is given. */
export const runRecord = (attempt: Attempt): Fields => {
	const family = attempt.family ?? "early_game";
	const task = attempt.task ?? "pickaxe";
	const capS = attempt.capS ?? 300;
	const human = attempt.agent === "human";
	const scenario = family === "bench" ? `bench/${task}` : "early_game-3";
	const startedAt = attempt.startedAt ?? "2026-10-24T09:00:00.000Z";
	const label = attempt.label ?? (human ? "human" : "programming");

	const common: Fields = {
		schema_version: 1,
		backfilled: false,
		task: {
			id: `${scenario}/${task}`,
			name: task,
			scenario,
			family,
			seed: 3,
			scene_digest: "bb7e0ff966ff",
			objective: "Make a stone pickaxe.",
			cap_s: capS,
			version: family === "bench" ? `${task}-${capS}` : taskVersion("bb7e0ff966ff", "Make a stone pickaxe.", capS, 0),
		},
		agent: {
			name: human ? "human" : "programming",
			label,
			version: attempt.version === undefined ? "aaaaaaaaaaaa" : attempt.version,
			commit: null,
			dirty: null,
			diff_sha256: null,
			untracked_sha256: null,
			models: human ? {} : { main: "claude/claude-opus-5-5" },
			switches: { heightGrid: false },
			source_frame_size: { width: 854, height: 480 },
			cmd: [],
			args: [],
			run_dir: null,
		},
		trial: { run_id: attempt.runId, set: "lamo", host: "hp", player: "lamo", run_dir: `/runs/${attempt.runId}`, started_at: startedAt, ended_at: startedAt },
		files: { result: "result.json" },
		evaluator_files: ["result.json"],
	};

	const described = attempt.description === null ? common : { ...common, description: attempt.description ?? description(human ? { agent: null } : {}) };

	if (attempt.failure !== undefined) return { ...described, outcome: "failed", failure: attempt.failure };
	const doneS = attempt.doneS ?? null;

	const scored: Fields = {
		...described,
		outcome: "scored",
		verifier: {
			rewards: { done: doneS === null ? 0 : 1, ...attempt.rewards },
			end: doneS === null ? "time" : "done",
			done: doneS !== null,
			time_to_done_s: doneS,
			run_s: doneS ?? capS,
			milestones: {},
			deaths: 0,
		},
		validity: {
			status: attempt.status ?? "ok",
			client_options_changed: [],
			paused_s: 0,
			unresumed_wait: false,
			rate_limited_calls: attempt.status === "rate-limited" ? 1 : 0,
			agent_outcome: "stopped",
		},
		usage: human
			? null
			: { cost_usd: 0.5, tokens: { input: 902, output: 143, cache_read: 2134, cache_write: 10 }, mind_turns: 3, model_calls: { main: 3 }, inputs_applied: 20, inputs_refused: 1, papercuts: 0 },
		recordings: { server: null, client_frames: null },
	};

	const coded = attempt.code === undefined ? scored : { ...scored, code: attempt.code };

	return { ...coded, ...Object.fromEntries(Object.entries(attempt.sections ?? {}).map(([section, fields]) => [section, { ...asFields(coded[section]), ...fields }])) };
};

/** A temporary directory, removed by the returned function. */
export const temporary = (): readonly [directory: string, remove: () => void] => {
	const directory = mkdtempSync(join(tmpdir(), "liveeval-test-"));

	return [directory, () => rmSync(directory, { recursive: true, force: true })];
};

/** liveeval writes rewards as Python floats (`1.0`), and Harbor's models keep that apart from an int. */
const rewardsAsFloats = (key: string, value: Json): Json | Readonly<Record<string, Json | RawJSON>> =>
	key === "rewards" ? Object.fromEntries(Object.entries(asFields(value)).map(([name, reward]) => [name, Predicate.isNumber(reward) ? JSON.rawJSON(pythonFloat(reward)) : reward])) : value;

/** Writes `record` to `runs/<runId>/run.json` and returns the run directory. */
export const writeRun = (runs: string, runId: string, record: Fields): string => {
	const runDir = join(runs, runId);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "run.json"), JSON.stringify(record, rewardsAsFloats));

	return runDir;
};

/** Writes each attempt's record and returns the run directories. */
export const writeRuns = (runs: string, attempts: ReadonlyArray<Attempt>): string[] => attempts.map((attempt) => writeRun(runs, attempt.runId, runRecord(attempt)));

/** A finished programming run's manifest as the sandbox writes it, after the #258 run's (Kimi at effort max). */
export const agentManifest: Manifest = {
	"schemaVersion": 1,
	"run": "fixture-run",
	"traceSchema": 1,
	"status": "finished",
	"startedAt": "2026-11-21T21:26:37.134Z",
	"endedAt": "2026-11-21T22:27:50.744Z",
	"harness": "programming-agent",
	"code": {
		"commit": "1d2e9549688b21195dc765fd859d0da922daf0a1",
		"dirty": false,
		"diffSha256": null,
		"untrackedSha256": "d2948a49cd66bbabe2817b1004f00238bd0777f0a0c1c9c05ed1dfa3f8c44c92",
	},
	"versions": {
		"sdk": "0.2.0",
		"protocol": 16,
		"sdkLibraries": {
			"better-result": "3.0.1",
		},
		"sdkLibrariesSha256": "1d9e52f7abba5c8372dd141c6e3225a4d7713e2a6d90c37c6ad2038c627b7346",
		"bun": "1.4.2",
		"podman": "podman version 5.8.9",
		"image": "localhost/lamo-sandbox:latest",
		"imageId": "84587ed99ecba17abde7e146b6d397ab8edb7c89878a41f65a110e51fac59df4",
		"seccompPin": "common/v0.67.2 62c711d302a4349b959816d5f3d1b5d8b3a7df73",
	},
	"set": {
		"player": "lamo",
		"server": "localhost:25565",
		"client": "http://127.0.0.1:8778",
	},
	"knowledge": {
		"seedSha256": null,
	},
	"switches": {
		"heightGrid": true,
		"crosshair": true,
		"entities": true,
		"visibleSurfaces": false,
		"subtitles": false,
		"screenCues": false,
		"itemNames": false,
		"gridAhead": 5,
		"gridOwnColumn": false,
		"pngLevel": null,
		"stateDump": true,
		"porcelain": true,
		"frames": true,
		"jpegFrameQuality": 80,
		"act": false,
	},
	"models": {
		"main": {
			"route": "cerebras",
			"model": "moonshotai-kimi-k3.1-pro-trial",
			"effort": "max",
		},
		"haiku": {
			"route": "cerebras",
			"model": "moonshotai-kimi-k3.1-pro-trial",
			"effort": "max",
		},
		"sonnet": {
			"route": "cerebras",
			"model": "moonshotai-kimi-k3.1-pro-trial",
			"effort": "max",
		},
		"opus": {
			"route": "cerebras",
			"model": "moonshotai-kimi-k3.1-pro-trial",
			"effort": "max",
		},
		"decision": {
			"route": "typesafeai",
			"model": "perplexity/pplx-decider-v1.2-20261016",
		},
	},
	"mainModel": "main",
	"limits": {
		"resources": {
			"memoryBytes": 536870912,
			"pids": 128,
			"fileBytes": 67108864,
			"workspaceSoftBytes": 268435456,
			"workspaceSoftEntries": 10000,
			"workspaceSampleMs": 1000,
			"brokerRequestsInFlight": 16,
			"brokerRefusalsPerWindow": 32,
			"brokerRefusalWindowMs": 1000,
			"brokerResponseBytes": 16777216,
		},
		"spendUsd": 20,
		"modelCallsInFlight": 4,
		"modelCallsInFlightPerExecution": 2,
		"spendCapUsd": 20,
		"controlLeaseMs": 1000,
		"logRecords": 10000,
		"logBytes": 50000000,
		"timeCapS": 3600,
	},
	"tools": {
		"available": ["bash", "read", "write", "edit"],
		"disabled": [],
	},
	"imageWindow": {
		"min": 8,
		"max": 10,
	},
	"compaction": {
		"background_start_tokens": 40000,
		"keep_recent_tokens": 6000,
		"reserve_tokens": 197000,
	},
	"pause": {
		"firstWaitMs": 2000,
		"maxWaitMs": 60000,
		"maxPauseMs": 900000,
	},
	"objective": "Make an iron sword. After that, each iron ingot in your inventory when the run ends counts too.",
	"outcome": {
		"ended": "finished",
		"idleS": 0,
		"quietS": 0,
		"lastTurnS": 3532.9,
		"nudges": 0,
	},
	"stopFailures": [],
};
