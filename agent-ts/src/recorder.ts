import { appendFileSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "./digest.ts";

/**
 * Where a run writes what it did: a manifest, one JSON line per call or event, and the frames by content hash. The models never read it.
 * Nothing secret goes in: callers pass requests with the image replaced by its hash, and responses without headers.
 */
export class RunRecorder {
	private readonly started = new Date().toISOString();

	constructor(
		readonly dir: string,
		private readonly label: string,
	) {
		mkdirSync(join(dir, "frames"), { recursive: true });
		this.manifest({ status: "running" });
	}

	private manifest(extra: Record<string, string | number>): void {
		const body = { run: this.label, started_at: this.started, ...extra };
		writeFileSync(join(this.dir, "manifest.json.tmp"), `${JSON.stringify(body)}\n`);
		renameSync(join(this.dir, "manifest.json.tmp"), join(this.dir, "manifest.json"));
	}

	/** Saves a frame under its hash and returns the hash. */
	saveFrame(png: Uint8Array): string {
		const sha = sha256Hex(png);
		writeFileSync(join(this.dir, "frames", `${sha.slice(0, 16)}.png`), png);
		return sha;
	}

	/** One model exchange, whole: the request as sent, the response as received, the usage and the time it took. */
	call(record: Record<string, unknown>): void {
		appendFileSync(join(this.dir, "calls.jsonl"), `${JSON.stringify({ t: new Date().toISOString(), ...record })}\n`);
	}

	event(kind: string, data: Record<string, unknown> = {}): void {
		appendFileSync(join(this.dir, "events.jsonl"), `${JSON.stringify({ t: new Date().toISOString(), kind, ...data })}\n`);
	}

	end(status: string): void {
		this.manifest({ status, ended_at: new Date().toISOString() as string });
	}
}

/** The run directory: `$LAMO_RUN_DIR` when the evaluator sets it, else `logs/runs/<stamp>-<label>` under the repo. */
export function runDirectory(repoRoot: string, label: string): string {
	const fromEnv = process.env.LAMO_RUN_DIR;
	if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
	const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
	return join(repoRoot, "logs", "runs", `${stamp}-${label}`);
}
