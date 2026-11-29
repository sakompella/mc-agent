import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { pinnedPodman } from "./launcher.ts";
import { RateLimitPolicy } from "./models/rate-limit.ts";
import { PROTOCOL_VERSION } from "./protocol.ts";
import { recordParser, versionedRecordParser } from "./record-parser.ts";
import { ResourceLimits } from "./resource-limits.ts";
import { StepFailure } from "./steps.ts";
import { JsonValue } from "./trace.ts";

const REPO = resolve(import.meta.dir, "..", "..");

/** The version of the trace's `TraceLine` schema. A reader of an old run checks it. */
export const TRACE_SCHEMA = 1;

/** The version of the manifest's schema, its `schemaVersion`. A manifest without one is from before manifests had versions. */
export const MANIFEST_VERSION = 1;

const NullableString = Type.Union([Type.String(), Type.Null()]);

/** `dirty` when tracked files differ from the commit, and the sha256 of that diff; the sha256 of the untracked files git does not ignore, their paths and contents. */
const Code = Type.Object({ commit: NullableString, dirty: Type.Boolean(), diffSha256: NullableString, untrackedSha256: NullableString });

/** `protocol` is the broker protocol the run's SDK speaks, which changes whenever an observation or an action does; manifests from before it was recorded lack it. `imageId` is the id podman gave `image` when the run started; `podman` is the pinned launcher binary's version, null when it is unavailable. `sdkLibraries` are the libraries the SDK vendors, with their versions, and `sdkLibrariesSha256` names the shared bundle the run mounted them from. */
const Versions = Type.Object({
	sdk: Type.String(),
	protocol: Type.Optional(Type.Integer()),
	sdkLibraries: Type.Record(Type.String(), Type.String()),
	sdkLibrariesSha256: Type.String(),
	bun: Type.String(),
	podman: NullableString,
	image: Type.String(),
	imageId: NullableString,
	seccompPin: Type.String(),
});

const Limits = Type.Object({
	resources: ResourceLimits,
	spendUsd: Type.Number(),
	/** The whole run's spend cap in US dollars, every model call counted; null for a run with none. Manifests from before the cap lack it. */
	spendCapUsd: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
	/** How long the mod kept the control session without a renewal; manifests from before the setting lack it and had 1000. */
	controlLeaseMs: Type.Optional(Type.Number()),
	/** How long the run could go without the bridge's control session, over all its outages, before it failed; manifests from before the setting lack it and failed at the first loss. */
	controlOutageMs: Type.Optional(Type.Number()),
	modelCallsInFlight: Type.Number(),
	modelCallsInFlightPerExecution: Type.Number(),
	logRecords: Type.Number(),
	logBytes: Type.Number(),
	timeCapS: Type.Union([Type.Number(), Type.Null()]),
});

/**
 * What the agent started with beyond the base workspace: the sha256 of the files a seed put in `/work/docs` and `/work/code`, null when no seed was given; only in a run that had the game
 * wiki, `wikiSha256`, the sha256 of the files `/work/wiki` was filled with; and only in a run that had a library (ADR-0050), `libraryCommit`, the commit mounted at `/library`.
 */
const Knowledge = Type.Object({ seedSha256: NullableString, wikiSha256: Type.Optional(Type.String()), libraryCommit: Type.Optional(Type.String()) });

/** The main conversation's tools and those disabled in it; null when no main loop ran. */
const Tools = Type.Union([Type.Object({ available: Type.Immutable(Type.Array(Type.String())), disabled: Type.Immutable(Type.Array(Type.String())) }), Type.Null()]);

const ImageWindow = Type.Object({ min: Type.Integer(), max: Type.Integer() });

const ManifestFields = {
	run: Type.String(),
	traceSchema: Type.Number(),
	status: Type.Union([Type.Literal("running"), Type.Literal("finished"), Type.Literal("interrupted")]),
	startedAt: Type.String(),
	endedAt: NullableString,
	/** What ran the run: the programming agent's main loop, or `program run`. */
	harness: Type.Union([Type.Literal("programming-agent"), Type.Literal("program-run")]),
	code: Code,
	versions: Versions,
	set: Type.Object({ player: NullableString, server: NullableString, client: NullableString }),
	knowledge: Knowledge,
	/** The helper reads on, how far the height grid reaches (`gridAhead`, `gridOwnColumn`), the PNG level, whether bash results, deaths and nudges end with the state (`stateDump`), whether `mcsdk` has `bot` (`porcelain`) and whether agent code and models may get images (`frames`), the JPEG quality of the images the main loop's model gets, null for PNG (`jpegFrameQuality`) and whether the main loop has the `act` tool (`act`); manifests from before each lack it. */
	switches: Type.Object({
		heightGrid: Type.Boolean(),
		crosshair: Type.Boolean(),
		entities: Type.Boolean(),
		visibleSurfaces: Type.Optional(Type.Boolean()),
		gridAhead: Type.Optional(Type.Number()),
		gridOwnColumn: Type.Optional(Type.Boolean()),
		itemNames: Type.Optional(Type.Boolean()),
		coordinates: Type.Optional(Type.Boolean()),
		around: Type.Optional(Type.Boolean()),
		screenCues: Type.Optional(Type.Boolean()),
		subtitles: Type.Optional(Type.Boolean()),
		pngLevel: Type.Union([Type.Number(), Type.Null()]),
		stateDump: Type.Optional(Type.Boolean()),
		porcelain: Type.Optional(Type.Boolean()),
		frames: Type.Optional(Type.Boolean()),
		jpegFrameQuality: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
		act: Type.Optional(Type.Boolean()),
	}),
	/** The run's one table of model aliases, and the alias of the main loop's model, if a main loop ran. */
	models: Type.Record(
		Type.String(),
		Type.Object({ route: Type.String(), model: Type.String(), effort: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("max")])) }),
	),
	mainModel: NullableString,
	limits: Limits,
	tools: Tools,
	/** Between how many of the newest image-bearing tool results since the last compaction keep their images in the main loop's model requests (`IMAGE_WINDOW`); null when no main loop ran. Manifests from before images were windowed lack it. */
	imageWindow: Type.Optional(Type.Union([ImageWindow, Type.Null()])),
	/** The run spec's compaction settings the main loop used: thresholds over `compactionFor`'s and the summary prompt; null for none. Manifests from before run specs lack it. */
	compaction: Type.Optional(
		Type.Union([
			Type.Object({
				background_start_tokens: Type.Optional(Type.Integer()),
				keep_recent_tokens: Type.Optional(Type.Integer()),
				reserve_tokens: Type.Optional(Type.Integer()),
				prompt: Type.Optional(Type.Union([Type.Literal("stock"), Type.Literal("game"), Type.Literal("shelley")])),
			}),
			Type.Null(),
		]),
	),
	/** The run spec the agent was given (`agent --config`), as `RunSpec` in `liveeval/src/run-spec.ts` encodes it; null for `program run`. Manifests from before run specs lack it. */
	spec: Type.Optional(Type.Union([JsonValue, Type.Null()])),
	/** The team the run played in: its directory and roster; null for a run alone. Manifests from before teams lack it. */
	team: Type.Optional(
		Type.Union([Type.Object({ dir: Type.String(), roster: Type.Immutable(Type.Array(Type.Object({ name: Type.String(), outside: Type.Optional(Type.Literal(true)) }))) }), Type.Null()]),
	),
	/** How long the run waits out a rate limit with the game paused. */
	pause: RateLimitPolicy,
	objective: Type.String(),
	outcome: Type.Union([JsonValue, Type.Null()]),
	/** The cleanup steps that failed when the run stopped; empty before. */
	stopFailures: Type.Immutable(Type.Array(StepFailure)),
};

/**
 * What a run says about itself (#77), in `records/manifest.json`: written when it starts, with status `running`, and again when it ends, `finished`, with the cleanup steps that failed.
 * `reconcile` marks a run whose runtime died `interrupted`.
 */
export const Manifest = Type.Object({ schemaVersion: Type.Literal(MANIFEST_VERSION), ...ManifestFields });

export type Manifest = Static<typeof Manifest>;

/** A manifest from before manifests had versions, after the REPL was removed: the fields added since may be absent, which says nothing of their value. */
export const HistoricalManifest = Type.Object({
	...ManifestFields,
	versions: Type.Object({ ...Versions.properties, sdkLibraries: Type.Optional(Versions.properties.sdkLibraries), sdkLibrariesSha256: Type.Optional(Type.String()) }),
	knowledge: Type.Optional(Knowledge),
	limits: Type.Object({
		...Limits.properties,
		resources: Type.Object({ ...ResourceLimits.properties, brokerRefusalsPerWindow: Type.Optional(Type.Number()), brokerRefusalWindowMs: Type.Optional(Type.Number()) }),
	}),
	stopFailures: Type.Optional(ManifestFields.stopFailures),
});

export type HistoricalManifest = Static<typeof HistoricalManifest>;

/** A manifest of any run since the REPL was removed. */
export type RecordedManifest = Manifest | HistoricalManifest;

export class ManifestInvalid extends TaggedError("ManifestInvalid")<{ message: string }> {}

export const parseManifest = recordParser(Manifest, ManifestInvalid);

/** A manifest of any run since the REPL was removed. A REPL-era manifest is the one without `tools`. */
export const parseRecordedManifest = versionedRecordParser({
	name: "manifest",
	version: MANIFEST_VERSION,
	current: Manifest,
	historical: HistoricalManifest,
	replEra: Type.Object({ tools: Type.Optional(Type.Never()) }),
	Invalid: ManifestInvalid,
});

/** What the caller knows of a run that the runtime cannot find out itself. */
export type RunAbout = Pick<Manifest, "harness" | "objective" | "set" | "mainModel" | "tools" | "compaction" | "spec"> & { timeCapS: number | null; imageWindow: Static<typeof ImageWindow> | null };

const output = (command: string[], cwd = REPO): string | null => {
	const ran = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "ignore" });

	return ran.success ? ran.stdout.toString() : null;
};

/** The repository's commit, what tracked files differ from it, and what untracked files it has: either changes the code that ran. */
export const codeRevision = (repo = REPO): Manifest["code"] => {
	const commit = output(["git", "rev-parse", "HEAD"], repo)?.trim() ?? null;
	const diff = output(["git", "diff", "HEAD", "--binary"], repo) ?? "";

	const untracked = (output(["git", "ls-files", "--others", "--exclude-standard", "-z"], repo) ?? "")
		.split("\0")
		.filter((path) => path !== "")
		.sort();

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
	const binary = pinnedPodman();
	const podman = binary.isErr() ? null : (output([binary.value, "--version"])?.trim() ?? null);

	return {
		sdk: sdkVersion(),
		protocol: PROTOCOL_VERSION,
		sdkLibraries: sdkLibraries.libraries,
		sdkLibrariesSha256: sdkLibraries.sha256,
		bun: Bun.version,
		podman,
		image,
		imageId,
		seccompPin: `${pin.tag} ${pin.commit}`,
	};
};

/** Writes the manifest whole, through a temporary file, so a reader never sees half of it. */
export const writeManifest = (path: string, manifest: RecordedManifest): void => {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
};
