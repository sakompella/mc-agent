import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RateLimitPolicy } from "./models/rate-limit.ts";
import type { StepFailure } from "./steps.ts";
import type { Json } from "./trace.ts";

const REPO = resolve(import.meta.dir, "..", "..");

/** The version of the trace's `TraceLine` schema. A reader of an old run checks it. */
export const TRACE_SCHEMA = 1;

export type ModelTable = Record<string, { route: string; model: string }>;

/**
 * What a run says about itself (#77), in `records/manifest.json`: written when it starts, with status `running`, and again when it ends, `finished`, with the cleanup steps that failed.
 * `reconcile` marks a run whose runtime died `interrupted`.
 */
export type Manifest = {
	run: string;
	traceSchema: number;
	status: "running" | "finished" | "interrupted";
	startedAt: string;
	endedAt: string | null;
	/** What ran the run: the programming agent's main loop, or `program run`. */
	harness: "programming-agent" | "program-run";
	/** `dirty` when tracked files differ from the commit, and the sha256 of that diff; the sha256 of the untracked files git does not ignore, their paths and contents. */
	code: { commit: string | null; dirty: boolean; diffSha256: string | null; untrackedSha256: string | null };
	/** `imageId` is the id podman gave `image` when the run started; `podman` is null when no podman is on the PATH. `sdkLibraries` are the libraries the SDK vendors, with their versions, and `sdkLibrariesSha256` names the shared bundle the run mounted them from. */
	versions: { sdk: string; sdkLibraries: Record<string, string>; sdkLibrariesSha256: string; bun: string; podman: string | null; image: string; imageId: string | null; seccompPin: string };
	set: { player: string | null; server: string | null; client: string | null };
	/** The sha256 of the files `/work/skills` and `/work/wiki` were filled with at the start; null when they started empty. */
	knowledge: { seedSha256: string | null };
	switches: { heightGrid: boolean; crosshair: boolean; entities: boolean; pngLevel: number | null; autoRespawn: boolean };
	/** The run's one table of model aliases, and the alias of the main loop's model, if a main loop ran. */
	models: ModelTable;
	mainModel: string | null;
	limits: { resources?: typeof import("./resource-limits.ts").RESOURCE_LIMITS; spendUsd: number; modelCallsInFlight: number; modelCallsInFlightPerExecution: number; logRecords: number; logBytes: number; timeCapS: number | null };
	/** The main conversation's tools and those disabled in it; null when no main loop ran. */
	tools: { available: readonly string[]; disabled: readonly string[] } | null;
	/** How long the run waits out a rate limit with the game paused. */
	pause: RateLimitPolicy;
	objective: string;
	outcome: Json | null;
	/** The cleanup steps that failed when the run stopped; empty before. */
	stopFailures: readonly StepFailure[];
};

/** What the caller knows of a run that the runtime cannot find out itself. */
export type RunAbout = Pick<Manifest, "harness" | "objective" | "set" | "mainModel" | "tools"> & { timeCapS: number | null };

const output = (command: string[], cwd = REPO): string | null => {
	const ran = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "ignore" });

	return ran.success ? ran.stdout.toString() : null;
};

/** The repository's commit, what tracked files differ from it, and what untracked files it has: either changes the code that ran. */
export const codeRevision = (repo = REPO): Manifest["code"] => {
	const commit = output(["git", "rev-parse", "HEAD"], repo)?.trim() ?? null;
	const diff = output(["git", "diff", "HEAD", "--binary"], repo) ?? "";
	const untracked = (output(["git", "ls-files", "--others", "--exclude-standard", "-z"], repo) ?? "").split("\0").filter((path) => path !== "").sort();
	const files = new Bun.CryptoHasher("sha256");

	for (const path of untracked) {
		const content = readFileSync(join(repo, path));

		files.update(`${path}\0${content.byteLength}\0`).update(content);
	}

	return {
		commit,
		dirty: diff !== "",
		diffSha256: diff === "" ? null : new Bun.CryptoHasher("sha256").update(diff).digest("hex"),
		untrackedSha256: untracked.length === 0 ? null : files.digest("hex"),
	};
};

export const sdkVersion = (): string => JSON.parse(readFileSync(join(REPO, "mcsdk", "package.json"), "utf8")).version;

export const hostVersions = (image: string, imageId: string | null, sdkLibraries: { sha256: string; libraries: Record<string, string> }): Manifest["versions"] => {
	const pin = JSON.parse(readFileSync(join(REPO, "sandbox", "seccomp", "pin.json"), "utf8"));
	const podman = Bun.which("podman") === null ? null : (output(["podman", "--version"])?.trim() ?? null);

	return { sdk: sdkVersion(), sdkLibraries: sdkLibraries.libraries, sdkLibrariesSha256: sdkLibraries.sha256, bun: Bun.version, podman, image, imageId, seccompPin: `${pin.tag} ${pin.commit}` };
};

/** Writes the manifest whole, through a temporary file, so a reader never sees half of it. */
export const writeManifest = (path: string, manifest: Manifest): void => {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
};
