import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { LoopConfig } from "./config.ts";
import type { Outcome } from "./episode.ts";
import { localIso } from "./log.ts";
import { type ModelSpec, thinkingFields } from "./model.ts";
import { promptFileNames } from "./prompt.ts";

export const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

export type GitState = { commit: string; dirty: boolean; dirty_files: number };

/** The commit the run was made at. `dirty` says the working tree had uncommitted changes, so the commit alone does not name the code. */
export function gitState(repoRoot: string): GitState | null {
	const git = (...args: string[]) => spawnSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" });
	const head = git("rev-parse", "HEAD");
	const status = git("status", "--porcelain");
	if (head.status !== 0 || status.status !== 0) return null;
	const changed = status.stdout.split("\n").filter(Boolean).length;
	return { commit: head.stdout.trim(), dirty: changed > 0, dirty_files: changed };
}

/** sha256 of each prompt file the variant reads, by file name. */
export function promptHashes(dir: string, variant: string): Record<string, string> {
	return Object.fromEntries(promptFileNames(variant).map((name) => [name, sha256(readFileSync(join(dir, name)))]));
}

export type RunStatus = "running" | "finished" | "interrupted";

/** `manifest.json` of a run directory. The agent writes it. `context` is what the evaluator passed in `CLEF_RUN_CONTEXT`, verbatim. */
export type Manifest = {
	schema: 1;
	run_id: string;
	harness: "agent-ts";
	label: string;
	objective: string;
	status: RunStatus;
	started_at: string;
	ended_at: string | null;
	outcome: Outcome | null;
	steps: number | null;
	/** Times the run was resumed after a crash or an interrupt. */
	resumes: number;
	git: GitState | null;
	host: string;
	argv: string[];
	prompt: { variant: string; dir: string; files: Record<string, string> };
	model: { id: string; max_tokens: number; request_fields: ReturnType<typeof thinkingFields> };
	limits: { seconds: number; max_steps: number };
	loop: LoopConfig;
	context: Record<string, unknown>;
	store: string | null;
	store_deleted: boolean;
	/** The check of the store's export to text: row counts per table and whether the rebuilt rows matched. Null while the store lives. */
	store_export: { verified: boolean; rows: number; tables: Record<string, number>; images: number; store_bytes: number; store_jsonl_sha256: string; problems: string[] } | null;
	size: { files: number; bytes: number; frame_files: number; frame_bytes: number } | null;
};

export type ManifestInit = {
	runId: string;
	label: string;
	objective: string;
	nowMs: number;
	repoRoot: string;
	argv: readonly string[];
	spec: ModelSpec;
	prompts: { dir: string; variant: string };
	limits: { seconds: number; maxSteps: number };
	loop: LoopConfig;
	context: Record<string, unknown>;
	store: string | null;
};

export function newManifest(init: ManifestInit): Manifest {
	return {
		schema: 1,
		run_id: init.runId,
		harness: "agent-ts",
		label: init.label,
		objective: init.objective,
		status: "running",
		started_at: localIso(init.nowMs),
		ended_at: null,
		outcome: null,
		steps: null,
		resumes: 0,
		git: gitState(init.repoRoot),
		host: hostname(),
		argv: [...init.argv],
		prompt: { variant: init.prompts.variant, dir: init.prompts.dir, files: promptHashes(init.prompts.dir, init.prompts.variant) },
		model: { id: init.spec.id, max_tokens: init.spec.maxTokens, request_fields: thinkingFields(init.spec.thinking) },
		limits: { seconds: init.limits.seconds, max_steps: init.limits.maxSteps },
		loop: init.loop,
		context: init.context,
		store: init.store,
		store_deleted: false,
		store_export: null,
		size: null,
	};
}

/** The line of a run in `logs/runs/index.jsonl`. `result` is filled by the evaluator (`tools/runlog.py reindex`). */
export type IndexEntry = {
	run_id: string;
	source: "run";
	started_at: string;
	ended_at: string | null;
	status: RunStatus;
	harness: string;
	label: string;
	model: string;
	thinking: string;
	prompt: string;
	objective: string;
	outcome: Outcome | null;
	steps: number | null;
	scenario: unknown;
	family: unknown;
	seed: unknown;
	git_commit: string | null;
	git_dirty: boolean | null;
	bytes: number | null;
};

export function indexEntry(m: Manifest): IndexEntry {
	const thinking = m.model.request_fields.thinking;
	return {
		run_id: m.run_id,
		source: "run",
		started_at: m.started_at,
		ended_at: m.ended_at,
		status: m.status,
		harness: m.harness,
		label: m.label,
		model: m.model.id,
		thinking: [thinking.type, thinking.display].filter(Boolean).join("+"),
		prompt: m.prompt.variant,
		objective: m.objective,
		outcome: m.outcome,
		steps: m.steps,
		scenario: m.context.scenario ?? null,
		family: m.context.family ?? null,
		seed: m.context.seed ?? null,
		git_commit: m.git?.commit ?? null,
		git_dirty: m.git?.dirty ?? null,
		bytes: m.size?.bytes ?? null,
	};
}

export const writeJsonAtomic = (path: string, value: unknown): void => {
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(tmp, path);
};

type IndexLine = { run_id: string } & Record<string, unknown>;

/**
 * One line per run, keyed by `run_id`. A new run is appended. A known run is replaced, and keeps the fields the evaluator
 * added (`result`) that the agent does not know. Replacing rewrites the file through a rename, so a reader never sees half of it.
 */
export function upsertIndex(path: string, entry: IndexEntry): void {
	mkdirSync(dirname(path), { recursive: true });
	const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
	const parsed = lines.map((line) => JSON.parse(line) as IndexLine);
	const at = parsed.findIndex((line) => line.run_id === entry.run_id);
	if (at === -1) {
		appendFileSync(path, `${JSON.stringify({ ...entry, result: null })}\n`);
		return;
	}
	parsed[at] = { result: null, ...parsed[at], ...entry };
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, parsed.map((line) => `${JSON.stringify(line)}\n`).join(""));
	renameSync(tmp, path);
}
