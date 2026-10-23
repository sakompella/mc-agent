import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Json } from "./trace.ts";

const REPO = resolve(import.meta.dir, "..", "..");

/** The version of the trace's `TraceLine` schema. A reader of an old run checks it. */
export const TRACE_SCHEMA = 1;

export type ModelTable = Record<string, { route: string; model: string }>;

/** What a run says about itself (#77), in `records/manifest.json`: written when it starts, with status `running`, and again when it ends. */
export type Manifest = {
	run: string;
	traceSchema: number;
	status: "running" | "finished";
	startedAt: string;
	endedAt: string | null;
	/** What ran the run: the programming agent's main loop, or `program run`. */
	harness: "programming-agent" | "program-run";
	code: { commit: string | null; dirty: boolean; diffSha256: string | null };
	/** Null where nothing the runtime reads reports the version. */
	versions: { minecraft: string | null; mod: string | null; paper: string | null; telemetryPlugin: string | null; sdk: string; runtime: string | null; bun: string; podman: string | null; image: string; seccompPin: string };
	world: { seed: string | null; scene: { family: string; seed: number } | { area: string } | null; snapshot: string | null };
	set: { player: string | null; server: string | null; client: string | null };
	switches: { heightGrid: boolean; crosshair: boolean; entities: boolean; pngLevel: number | null };
	/** The run's one table of model aliases, and the alias of the main loop's model, if a main loop ran. */
	models: ModelTable;
	mainModel: string | null;
	limits: { spendUsd: number; modelCallsInFlight: number; modelCallsInFlightPerExecution: number; logRecords: number; logBytes: number; timeCapS: number | null };
	objective: string;
	outcome: Json | null;
};

/** What the caller knows of a run that the runtime cannot find out itself. */
export type RunAbout = Pick<Manifest, "harness" | "objective" | "set" | "mainModel"> & { timeCapS: number | null };

const output = (command: string[]): string | null => {
	const ran = Bun.spawnSync(command, { cwd: REPO, stdout: "pipe", stderr: "ignore" });

	return ran.success ? ran.stdout.toString() : null;
};

/** The repository's commit, whether the tree differs from it, and the sha256 of that difference. */
export const codeRevision = (): Manifest["code"] => {
	const commit = output(["git", "rev-parse", "HEAD"])?.trim() ?? null;
	const dirty = (output(["git", "status", "--porcelain"]) ?? "") !== "";
	const diff = dirty ? output(["git", "diff", "HEAD", "--binary"]) : null;

	return { commit, dirty, diffSha256: diff === null ? null : new Bun.CryptoHasher("sha256").update(diff).digest("hex") };
};

export const sdkVersion = (): string => JSON.parse(readFileSync(join(REPO, "mcsdk", "package.json"), "utf8")).version;

export const hostVersions = (image: string): Manifest["versions"] => {
	const pin = JSON.parse(readFileSync(join(REPO, "sandbox", "seccomp", "pin.json"), "utf8"));
	const podman = Bun.which("podman") === null ? null : (output(["podman", "--version"])?.trim() ?? null);

	return { minecraft: null, mod: null, paper: null, telemetryPlugin: null, sdk: sdkVersion(), runtime: null, bun: Bun.version, podman, image, seccompPin: `${pin.tag} ${pin.commit}` };
};

/** Writes the manifest whole, through a temporary file, so a reader never sees half of it. */
export const writeManifest = (path: string, manifest: Manifest): void => {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
};
