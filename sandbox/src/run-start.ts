import type { HelperRead } from "../../mcsdk/src/public.ts";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { Result } from "better-result";
import { RATE_LIMIT_POLICY } from "./models/rate-limit.ts";
import { CONTROL_LEASE_MS } from "./bridge/lease.ts";
import { type AiConfig, aiLimits } from "./ai-config.ts";
import { frameFormatOf } from "./frame-format.ts";
import { RESOURCE_LIMITS } from "./resource-limits.ts";
import { BASH_WAIT_MS } from "./bash.ts";
import { DEFAULT_GRID_REACH } from "./helper-reads.ts";
import { prepareKnowledge } from "./knowledge.ts";
import { codeRevision, hostVersions, type Manifest, MANIFEST_VERSION, TRACE_SCHEMA } from "./manifest.ts";
import { LOG_LIMITS } from "./protocol.ts";
import { CONTROL_OUTAGE_MS } from "./control-outage.ts";
import { exportRunLibrary } from "./run-library.ts";
import { copySdk, LIBRARY_STORE, type LibraryBundle, libraryBundle } from "./run-sdk.ts";
import { fillWorkspace } from "./fill-workspace.ts";
import type { RunLayout, RuntimeOptions, Unshare } from "./runtime.ts";

/** The event log's name in the workspace: `/work/events.jsonl`. */
export const EVENT_LOG = "events.jsonl";

/** Copies a tree into the records, without following links (`copy-tree.ts`). */
export const COPY_TREE = resolve(import.meta.dir, "copy-tree.ts");

const KNOWLEDGE = resolve(import.meta.dir, "knowledge.ts");

/** Makes the run's directory, its control area, records and blobs, and the workspace unless one is carried; copies the run's SDK and links its library bundle. */
export const makeRunDir = (options: RuntimeOptions, layout: RunLayout): Result<LibraryBundle, string> =>
	Result.try(() => {
		for (const dir of [layout.dir, ...(options.carriedWorkspace === undefined ? [layout.workspace] : []), layout.control, layout.records, layout.blobs]) mkdirSync(dir, { mode: 0o700 });
		copySdk(layout.sdk, options.porcelain !== false);
		const bundle = libraryBundle(join(options.runsRoot, LIBRARY_STORE));

		symlinkSync(bundle.path, layout.libraries);

		return bundle;
	}).mapError((error) => `cannot make the run directory ${layout.dir}: ${String(error)}`);

/** Seeds the workspace: the carried workspace, without its bash logs and event log, or the knowledge seed's folders, or the seeded folders alone; answers the seed's sha256, null for a carried one. */
const seedWorkspace = async (options: RuntimeOptions, layout: RunLayout, unshare: Unshare): Promise<Result<string | null, string>> => {
	if (options.carriedWorkspace !== undefined)
		return (await unshare([process.execPath, COPY_TREE, resolve(options.carriedWorkspace), layout.workspace]))
			.andThen(() =>
				Result.try(() => {
					for (const left of [".bash", EVENT_LOG]) rmSync(join(layout.workspace, left), { recursive: true, force: true });

					return null;
				}),
			)
			.mapError((error) => `cannot carry the workspace ${options.carriedWorkspace}: ${String(error)}`);

	const seeded: Result<string | null, Error> =
		options.knowledgeSeed === undefined
			? Result.try(() => prepareKnowledge(layout.workspace, null))
			: (await unshare([process.execPath, KNOWLEDGE, resolve(options.knowledgeSeed), layout.workspace])).andThen((text) => Result.try(() => String(JSON.parse(text))));

	return seeded.mapError((error) => `cannot make the seeded folders ${options.knowledgeSeed === undefined ? "" : `from the seed ${options.knowledgeSeed}: `}${String(error)}`);
};

/** Copies the game wiki into the workspace, unless the workspace is carried or the run has none; answers its sha256. */
const seedWiki = async (options: RuntimeOptions, layout: RunLayout, unshare: Unshare): Promise<Result<string | null, string>> => {
	if (options.carriedWorkspace !== undefined || options.wikiDirectory === undefined) return Result.ok(null);
	const copied = (await unshare([process.execPath, KNOWLEDGE, "--wiki", resolve(options.wikiDirectory), layout.workspace])).andThen((text) => Result.try(() => String(JSON.parse(text))));

	return copied.mapError((error) => `cannot copy the wiki ${options.wikiDirectory}: ${String(error)}`);
};

/**
 * Prepares the workspace: seeds it (`seedWorkspace`), copies the wiki, exports the run's library into the records and fills the workspace (`fillWorkspace`);
 * answers what the manifest says of the knowledge the run started with.
 */
export const prepareWorkspace = async (options: RuntimeOptions, layout: RunLayout, aliases: AiConfig["aliases"], unshare: Unshare): Promise<Result<Manifest["knowledge"], string>> => {
	const seeded = await seedWorkspace(options, layout, unshare);

	if (seeded.isErr()) return Result.err(seeded.error);
	const wiki = await seedWiki(options, layout, unshare);

	if (wiki.isErr()) return Result.err(wiki.error);
	const { library } = options;
	const exported = library === undefined ? undefined : exportRunLibrary(library.repo, library.ref, layout.runLibrary);

	if (exported?.isErr() === true) return Result.err(`cannot give the run its library: ${exported.error.message}`);

	const filled = Result.try(() =>
		fillWorkspace(
			layout.workspace,
			options.reads ?? [],
			aliases,
			options.about.mainModel,
			options.stateDump ?? false,
			options.about.compaction?.prompt === "shelley",
			options.porcelain !== false,
			options.frames !== false,
			options.bashWaitMs ?? BASH_WAIT_MS,
			options.nudgePacing,
			options.act === true,
			options.team,
			library !== undefined,
		),
	);

	if (filled.isErr()) return Result.err(`cannot fill the workspace ${layout.workspace}: ${String(filled.error)}`);
	const knowledge: Manifest["knowledge"] = { seedSha256: seeded.value };

	if (wiki.value !== null) knowledge.wikiSha256 = wiki.value;

	const libraryCommit = exported?.unwrap();

	if (libraryCommit !== undefined) knowledge.libraryCommit = libraryCommit;

	return Result.ok(knowledge);
};

/** The JPEG quality of the images the main loop's model gets, null when they are PNG, no main loop runs, its model takes no image input or frames are off. */
const jpegQualityOf = (aliases: AiConfig["aliases"], mainModel: string | null, options: Pick<RuntimeOptions, "frames" | "frameFormat">): number | null => {
	const main = mainModel === null ? undefined : aliases[mainModel];
	const format = main === undefined || main.imageInput === false || options.frames === false ? undefined : frameFormatOf(options.frameFormat);

	return format?.kind === "jpeg" ? format.quality : null;
};

/** The switches the manifest records: the run's helper reads, the height grid's reach and the spec's switches. */
const switchesOf = (options: RuntimeOptions, aliases: AiConfig["aliases"]): Manifest["switches"] => {
	const reads = options.reads ?? [];
	const on = (read: HelperRead): boolean => reads.includes(read);
	const grid = options.gridReach ?? DEFAULT_GRID_REACH;

	return {
		heightGrid: on("heightGrid"),
		crosshair: on("crosshair"),
		entities: on("entities"),
		visibleSurfaces: on("visibleSurfaces"),
		subtitles: on("subtitles"),
		screenCues: on("screenCues"),
		itemNames: on("itemNames"),
		coordinates: on("coordinates"),
		around: on("around"),
		gridAhead: grid.ahead,
		gridOwnColumn: grid.ownColumn,
		pngLevel: null,
		stateDump: options.stateDump ?? false,
		porcelain: options.porcelain !== false,
		frames: options.frames !== false,
		jpegFrameQuality: jpegQualityOf(aliases, options.about.mainModel, options),
		act: options.act === true,
	};
};

/** The manifest of a run that has just started: `config` is its AI configuration, null when it is invalid; `imageId` the id of its image, null when it could not be inspected. */
export const startManifest = (options: RuntimeOptions, config: AiConfig | null | undefined, imageId: string | null, bundle: LibraryBundle, knowledge: Manifest["knowledge"]): Manifest => {
	const { about, team } = options;
	const aliases = config?.aliases ?? {};

	return {
		schemaVersion: MANIFEST_VERSION,
		run: options.run,
		traceSchema: TRACE_SCHEMA,
		status: "running",
		startedAt: new Date().toISOString(),
		endedAt: null,
		harness: about.harness,
		code: codeRevision(),
		versions: hostVersions(options.image, imageId, bundle),
		set: about.set,
		knowledge,
		switches: switchesOf(options, aliases),
		models: aliases,
		mainModel: about.mainModel,
		limits: {
			resources: RESOURCE_LIMITS,
			...aiLimits(config ?? undefined),
			controlLeaseMs: options.controlLeaseMs ?? CONTROL_LEASE_MS,
			controlOutageMs: options.controlOutageMs ?? CONTROL_OUTAGE_MS,
			...LOG_LIMITS,
			timeCapS: about.timeCapS,
		},
		tools: about.tools,
		imageWindow: about.imageWindow,
		compaction: about.compaction ?? null,
		spec: about.spec ?? null,
		team: team === undefined ? null : { dir: team.dir, roster: team.roster },
		pause: options.rateLimitPolicy ?? RATE_LIMIT_POLICY,
		objective: about.objective,
		outcome: null,
		stopFailures: [],
	};
};
