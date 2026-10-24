import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord";
import { sha256Hex } from "./digest.ts";
import type { Span, Trace } from "../../sandbox/src/models/trace.ts";

/** The fields of `manifest.json` beyond the run's label and start. */
export type ManifestFields = { [key: string]: JsonValue };

/**
 * Where a run writes what it did: a manifest, one JSON line per call, event or timing span, and the frames by content hash. The models never read it.
 * Nothing secret goes in: callers pass requests with the image replaced by its hash, and responses without headers.
 */
export class RunRecorder {
	private readonly started = new Date().toISOString();
	private fields: ManifestFields;

	constructor(
		readonly dir: string,
		private readonly label: string,
		fields: ManifestFields = {},
	) {
		mkdirSync(join(dir, "frames"), { recursive: true });
		this.fields = fields;
		this.manifest({ status: "running" });
	}

	/** Rewrites the manifest with these fields added or replaced. */
	manifest(extra: ManifestFields): void {
		this.fields = { ...this.fields, ...extra };
		const body = { run: this.label, started_at: this.started, ...this.fields };
		writeFileSync(join(this.dir, "manifest.json.tmp"), `${JSON.stringify(body)}\n`);
		renameSync(join(this.dir, "manifest.json.tmp"), join(this.dir, "manifest.json"));
	}

	/** Saves a frame under its hash and returns the hash. */
	saveFrame(png: Uint8Array): string {
		const sha = sha256Hex(png);
		writeFileSync(join(this.dir, "frames", `${sha.slice(0, 16)}.png`), png);

		return sha;
	}

	/** One model exchange, whole: the request as sent, the response as received, the usage and the time it took. The fields are only written, so the caller's own object type is accepted as it is. */
	call<Entry extends object>(record: Entry): void {
		appendFileSync(join(this.dir, "calls.jsonl"), `${JSON.stringify({ t: new Date().toISOString(), ...record })}\n`);
	}

	/** One timing record (`trace.ts`), to `timings.jsonl`. */
	timing(span: Span): void {
		appendFileSync(join(this.dir, "timings.jsonl"), `${JSON.stringify({ t: new Date().toISOString(), ...span })}\n`);
	}

	/** The run's trace: spans on the agent's clock, written here. */
	trace(): Trace {
		return { now: () => performance.now(), write: (span) => this.timing(span) };
	}

	event<Data extends object>(kind: string, data?: Data): void {
		appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify({ t: new Date().toISOString(), kind, ...data })}\n`);
	}

	end(status: string, extra: ManifestFields = {}): void {
		this.manifest({ ...extra, status, ended_at: new Date().toISOString() });
	}
}

/** The run directory: `$LAMO_RUN_DIR` when the evaluator sets it, else `logs/runs/<stamp>-<label>` under the repo. */
export function runDirectory(repoRoot: string, label: string): string {
	const fromEnv = process.env.LAMO_RUN_DIR;

	if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);

	return join(repoRoot, "logs", "runs", `${stamp}-${label}`);
}
