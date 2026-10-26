import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { RateLimitPolicy } from "./models/rate-limit.ts";
import { recordParser } from "./record-parser.ts";
import { StepFailure } from "./steps.ts";
import { JsonValue } from "./trace.ts";

const REPO = resolve(import.meta.dir, "..", "..");

/** The version of the trace's `TraceLine` schema. A reader of an old run checks it. */
export const TRACE_SCHEMA = 1;

const NullableString = Type.Union([Type.String(), Type.Null()]);

/**
 * What a run says about itself (#77), in `records/manifest.json`: written when it starts, with status `running`, and again when it ends, `finished`, with the cleanup steps that failed.
 * `reconcile` marks a run whose runtime died `interrupted`.
 */
export const Manifest = Type.Object({
	run: Type.String(),
	traceSchema: Type.Number(),
	status: Type.Union([Type.Literal("running"), Type.Literal("finished"), Type.Literal("interrupted")]),
	startedAt: Type.String(),
	endedAt: NullableString,
	/** What ran the run: the programming agent's main loop, or `program run`. */
	harness: Type.Union([Type.Literal("programming-agent"), Type.Literal("program-run")]),
	/** `dirty` when tracked files differ from the commit, and the sha256 of that diff; the sha256 of the untracked files git does not ignore, their paths and contents. */
	code: Type.Object({ commit: NullableString, dirty: Type.Boolean(), diffSha256: NullableString, untrackedSha256: NullableString }),
	/** `imageId` is the id podman gave `image` when the run started; `podman` is null when no podman is on the PATH. `sdkLibraries` are the libraries the SDK vendors, with their versions, and `sdkLibrariesSha256` names the shared bundle the run mounted them from. */
	versions: Type.Object({ sdk: Type.String(), sdkLibraries: Type.Record(Type.String(), Type.String()), sdkLibrariesSha256: Type.String(), bun: Type.String(), podman: NullableString, image: Type.String(), imageId: NullableString, seccompPin: Type.String() }),
	set: Type.Object({ player: NullableString, server: NullableString, client: NullableString }),
	/** The sha256 of the files `/work/skills` and `/work/wiki` were filled with at the start; null when they started empty. */
	knowledge: Type.Object({ seedSha256: NullableString }),
	switches: Type.Object({ heightGrid: Type.Boolean(), crosshair: Type.Boolean(), entities: Type.Boolean(), pngLevel: Type.Union([Type.Number(), Type.Null()]) }),
	/** The run's one table of model aliases, and the alias of the main loop's model, if a main loop ran. */
	models: Type.Record(Type.String(), Type.Object({ route: Type.String(), model: Type.String() })),
	mainModel: NullableString,
	/** `resources` are `RESOURCE_LIMITS`. */
	limits: Type.Object({
		resources: Type.Optional(Type.Record(Type.String(), Type.Number())),
		spendUsd: Type.Number(),
		modelCallsInFlight: Type.Number(),
		modelCallsInFlightPerExecution: Type.Number(),
		logRecords: Type.Number(),
		logBytes: Type.Number(),
		timeCapS: Type.Union([Type.Number(), Type.Null()]),
	}),
	/** The main conversation's tools and those disabled in it; null when no main loop ran. */
	tools: Type.Union([Type.Object({ available: Type.Immutable(Type.Array(Type.String())), disabled: Type.Immutable(Type.Array(Type.String())) }), Type.Null()]),
	/** How long the run waits out a rate limit with the game paused. */
	pause: RateLimitPolicy,
	objective: Type.String(),
	outcome: Type.Union([JsonValue, Type.Null()]),
	/** The cleanup steps that failed when the run stopped; empty before. */
	stopFailures: Type.Immutable(Type.Array(StepFailure)),
});

export type Manifest = Static<typeof Manifest>;

export class ManifestInvalid extends TaggedError("ManifestInvalid")<{ message: string }> {}

export const parseManifest = recordParser(Manifest, ManifestInvalid);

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
