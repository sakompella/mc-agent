import type { HelperRead, StateDump } from "../../mcsdk/src/public.ts";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, relative, resolve } from "node:path";
import { Result, TaggedError } from "better-result";
import type { Clock } from "./bridge/clock.ts";
import { RATE_LIMIT_POLICY, type RateLimitPolicy } from "./models/rate-limit.ts";
import { CONTROL_LEASE_MS } from "./bridge/lease.ts";
import type { GamePort, ControlLoss } from "./bridge/port.ts";
import { type Static, Type } from "typebox";
import { type AiConfig, aiLimits, configuredAiOptions, isAiConfig } from "./ai-config.ts";
import { type AiOptions, createAi } from "./ai.ts";
import { type FrameSetting, frameFormatFor } from "./frame-format.ts";
import { createRunSpend, type RunSpend } from "./spend.ts";
import { writeBlob } from "./blobs.ts";
import { RESOURCE_LIMITS } from "./resource-limits.ts";
import { type Broker, type BrokerOptions, startBroker } from "./broker.ts";
import { type EventStream, openEventLog } from "./events.ts";
import { BASH_WAIT_MS } from "./bash.ts";
import { DEFAULT_GRID_REACH, type GridReach, helperReadsFact } from "./helper-reads.ts";
import { createForks, type Forks } from "./fork.ts";
import { createImages, KEPT_DEATH_FRAMES } from "./images.ts";
import { FRAMES_OFF_DOC, imageFree } from "./frames.ts";
import type { ImageRead } from "./workspace-image.ts";
import { Game } from "./game.ts";
import { CODE_DIR, KNOWLEDGE_DIR, prepareKnowledge, WIKI_DIR, WIKI_POINTER } from "./knowledge.ts";
import { checkoutImageInputs, staleImageRefusal } from "./image-inputs.ts";
import { type ImageInfo, inspectImage, type ImageRef, type Refused, runLabel, unshare } from "./launcher.ts";
import { codeRevision, hostVersions, type Manifest, MANIFEST_VERSION, type RunAbout, sdkVersion, TRACE_SCHEMA, writeManifest } from "./manifest.ts";
import { LOG_LIMITS, type RuntimeRequest, type RuntimeResults } from "./protocol.ts";
import { appendPauseLine, runRateLimits } from "./rate-limits.ts";
import { CONTROL_OUTAGE_MS, controlOutages, type GiveUp } from "./control-outage.ts";
import { openRunPause, type RunPause } from "./run-pause.ts";
import { type Heartbeats, openHeartbeats } from "./heartbeats.ts";
import type { NudgePacing } from "./stops.ts";
import { exportRunLibrary, type RunLibrary } from "./run-library.ts";
import { recordParser, versionedRecordParser } from "./record-parser.ts";
import type { Team } from "./team.ts";
import { type HostLaunch, type HostRecord, processStart, writeHostRecord } from "./reconcile.ts";
import { runSteps, type StepFailure } from "./steps.ts";
import type { Death } from "./respawn.ts";
import { type Json, openTraceFile, spanId } from "./trace.ts";

const SDK_SOURCE = resolve(import.meta.dir, "..", "..", "mcsdk");

const GIVE_UP_WHY: Record<GiveUp, string> = {
	limit: "not taken back in time",
	foreign: "another sender holds the bridge",
	keeper: "its lease keeper failed",
	unheld: "input could not be held back",
	closed: "game input closed",
};

/** The failure of a run that gave up on taking its lost control session back. */
const controlLostMessage = (loss: ControlLoss & { pausedMs: number; gaveUp: GiveUp }): string => `bridge control session lost: ${loss.reason}; ${GIVE_UP_WHY[loss.gaveUp]} after ${loss.pausedMs} ms`;

/** Where under the runs root the SDK library bundles are kept, shared by the runs. */
export const LIBRARY_STORE = ".sdk-libraries";

/** The example programs `/work/code` starts with, and the package and compiler settings it is run and checked under. */
/** The example in `code-template` that calls `mcsdk.bot`, left out of a workspace whose run has `mcsdk.bot` off. */
const BOT_EXAMPLE = "mine.ts";

const CODE_TEMPLATE = resolve(import.meta.dir, "..", "code-template");

/** The harness's own doc for the agent, which `/work/docs` starts with beside the SDK's readme. */
const HARNESS_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS.md");

/** The harness doc's section on the `compact` tool, for a run whose compaction is `shelley`. */
const HARNESS_COMPACT_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-compact.md");

const HARNESS_ACT_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-act.md");

/** The harness doc's section on the team's messages and shared folder, for a run that has a team. */
const HARNESS_TEAM_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-team.md");

/** The workspace folders the agent leaves programs and notes in for its later runs, which the library keeps after every run (ADR-0050): `/work/skills` and `/work/notes`. */
const KEPT_DIRS = ["skills", "notes"] as const;

/** The harness doc's section on `/library`, for a run that has a library snapshot (ADR-0050). */
const HARNESS_LIBRARY_DOC = resolve(import.meta.dir, "..", "agent-docs", "HARNESS-library.md");

const COPY_TREE = resolve(import.meta.dir, "copy-tree.ts");

const KNOWLEDGE = resolve(import.meta.dir, "knowledge.ts");

const WORKSPACE_IMAGE = resolve(import.meta.dir, "workspace-image.ts");

/** The event log's name in the workspace: `/work/events.jsonl`. */
const EVENT_LOG = "events.jsonl";

/**
 * One run's directory, below the runs root: the workspace (the only part mounted read-write), the control area (the broker's sockets, the trace and the host record, never mounted)
 * and the agent records: the manifest, the SDK the run used (mounted read-only), a record per bash command, blobs named by their sha256,
 * the papercut log, the main loop's session store, its text export and the transcript a continuation carries (`carriedTranscript`), the pause lines the evaluator follows (rate-limit waits and control outages), the workspace as the run left it, and the run's library snapshot (mounted read-only) when it has one.
 */
export const runLayout = (runsRoot: string, run: string) => {
	const dir = join(runsRoot, run);
	const records = join(dir, "records");

	return {
		dir,
		workspace: join(dir, "workspace"),
		control: join(dir, "control"),
		records,
		manifest: join(records, "manifest.json"),
		sdk: join(records, "sdk"),
		libraries: join(records, "sdk-libraries"),
		bash: join(records, "bash"),
		blobs: join(records, "blobs"),
		papercuts: join(records, "papercut.jsonl"),
		session: join(records, "session.sqlite"),
		conversation: join(records, "conversation.txt"),
		carry: join(records, "carry.txt"),
		rateLimits: join(records, "rate-limits.jsonl"),
		savedWorkspace: join(records, "workspace"),
		runLibrary: join(records, "library"),
		socket: join(dir, "control", "broker.sock"),
		forkSocket: join(dir, "control", "fork.sock"),
		runtimeSocket: join(dir, "control", "runtime.sock"),
		trace: join(dir, "control", "trace.jsonl"),
		events: join(dir, "workspace", EVENT_LOG),
		host: join(dir, "control", "host.json"),
	};
};

export type RunLayout = ReturnType<typeof runLayout>;

export const PAPERCUT_LINE_VERSION = 1;

const PapercutStamp = Type.Object({
	run: Type.String(),
	execution: Type.String(),
	span: Type.String(),
	phase: Type.Union([Type.Literal("play"), Type.Literal("post-run")]),
	sdk: Type.String(),
	at: Type.String(),
});

const PapercutFields = {
	stamp: PapercutStamp,
	claimed: Type.Object({ parent: Type.Union([Type.String(), Type.Null()]) }),
	report: Type.Object({ summary: Type.String(), expected: Type.String(), happened: Type.String(), reproduce: Type.Union([Type.String(), Type.Null()]) }),
};

/** A line of the run's papercut log: the stamp the host made (run, execution, span, phase, SDK version, time) apart from the parent the execution claimed, and the report. */
export const PapercutLine = Type.Object({ schemaVersion: Type.Literal(PAPERCUT_LINE_VERSION), ...PapercutFields });

export type PapercutLine = Static<typeof PapercutLine>;

/** A papercut line from before lines had versions, after the REPL was removed: its stamp may lack the phase. */
export const HistoricalPapercutLine = Type.Object({ ...PapercutFields, stamp: Type.Object({ ...PapercutStamp.properties, phase: Type.Optional(PapercutStamp.properties.phase) }) });

export type HistoricalPapercutLine = Static<typeof HistoricalPapercutLine>;

export type RecordedPapercutLine = PapercutLine | HistoricalPapercutLine;

export class PapercutLineInvalid extends TaggedError("PapercutLineInvalid")<{ message: string }> {}

export const parsePapercutLine = recordParser(PapercutLine, PapercutLineInvalid);

/** A papercut line of any run since the REPL was removed. A REPL-era line is one flat object, without `stamp`. */
export const parseRecordedPapercutLine = versionedRecordParser({
	name: "papercut line",
	version: PAPERCUT_LINE_VERSION,
	current: PapercutLine,
	historical: HistoricalPapercutLine,
	replEra: Type.Object({ stamp: Type.Optional(Type.Never()) }),
	Invalid: PapercutLineInvalid,
});

/** A local time stamp and a word, as run ids are elsewhere (`docs/LOGS.md`): `YYYYMMDD-HHMMSS-program` or `YYYYMMDD-HHMMSS-agent`. */
export const newRunId = (at: Date, word: "program" | "agent"): string => {
	const pad = (n: number) => String(n).padStart(2, "0");

	return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}-${word}`;
};

/** Makes a tree readable by every user, since the container user is a subordinate uid, and keeps what was executable (the SDK's commands) executable. */
const openToAll = (path: string): void => {
	const stat = statSync(path);
	const directory = stat.isDirectory();

	chmodSync(path, directory || (stat.mode & 0o100) !== 0 ? 0o755 : 0o644);

	if (directory) for (const entry of readdirSync(path)) openToAll(join(path, entry));
};

/** The libraries in a `node_modules` directory, scoped ones included, by name, with the version each package file names. */
const librariesIn = (dir: string): Record<string, string> =>
	Object.fromEntries(
		readdirSync(dir)
			.filter((name) => !name.startsWith("."))
			.flatMap((name) => (name.startsWith("@") ? readdirSync(join(dir, name)).map((scoped) => `${name}/${scoped}`) : [name]))
			.map((name): [string, string] => [name, JSON.parse(readFileSync(join(dir, name, "package.json"), "utf8")).version]),
	);

/** The SDK's vendored libraries as `bun install --frozen-lockfile` put them in its `node_modules`, the hidden entries left out: what the sandbox mounts as `/node_modules`. */
const SDK_LIBRARIES = join(SDK_SOURCE, "node_modules");

/** The libraries one bundle holds: where it is, the sha256 of its content, and each library's version. */
export type LibraryBundle = { path: string; sha256: string; libraries: Record<string, string> };

/** Every file under `dir` that a bundle keeps, by its path relative to `dir`, in a fixed order. */
const bundledFiles = (dir: string): string[] =>
	readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() || entry.isSymbolicLink())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.filter((path) => !path.split("/").some((part) => part.startsWith(".")))
		.sort();

/** The sha256 of the files under `dir`: each one's path, whether it is executable, and its bytes, or a symlink's target. */
const contentSha256 = (dir: string): string => {
	const hash = new Bun.CryptoHasher("sha256");

	for (const path of bundledFiles(dir)) {
		const at = join(dir, path);
		const link = lstatSync(at).isSymbolicLink();

		hash.update(`${path}\0${link ? "l" : (statSync(at).mode & 0o100) !== 0 ? "x" : "f"}\0`);
		hash.update(link ? readlinkSync(at) : readFileSync(at));
		hash.update("\0");
	}

	return hash.digest("hex");
};

/**
 * The SDK's libraries as one bundle under `store`, named by the sha256 of its content, made once and shared read-only by every run that uses the same libraries.
 * The bundle has an empty `mcsdk` directory, where the run's SDK is mounted over it. Checks that each dependency is there at the version the SDK's package file pins.
 */
export const libraryBundle = (store: string): LibraryBundle => {
	const libraries = librariesIn(SDK_LIBRARIES);
	const pinned: Record<string, string> = JSON.parse(readFileSync(join(SDK_SOURCE, "package.json"), "utf8")).dependencies;
	const missing = Object.entries(pinned).filter(([name, version]) => libraries[name] !== version);

	if (missing.length > 0) throw new Error(`mcsdk's ${missing.map(([name, version]) => `${name} ${version}`).join(", ")} is not installed; run bun install --frozen-lockfile in mcsdk`);
	const sha256 = contentSha256(SDK_LIBRARIES);
	const path = join(store, sha256);

	if (!existsSync(path)) {
		const making = join(store, `.${sha256}.${process.pid}`);

		mkdirSync(store, { recursive: true, mode: 0o755 });

		for (const file of bundledFiles(SDK_LIBRARIES)) cpSync(join(SDK_LIBRARIES, file), join(making, file), { verbatimSymlinks: true });
		mkdirSync(join(making, "mcsdk"));
		openToAll(making);
		renameOrDrop(making, path);
	}

	return { path, sha256, libraries };
};

/** Moves `from` to `to`, or removes it when another run made `to` first. */
const renameOrDrop = (from: string, to: string): void => {
	const moved = Result.try(() => renameSync(from, to));

	if (moved.isErr()) rmSync(from, { recursive: true, force: true });

	if (!existsSync(to)) throw moved.isErr() ? moved.error : new Error(`${to} is missing`);
};

/** The run's `src/porcelain.ts` with `porcelain` off: `mcsdk` without `bot`, in its type and its value. */
const WITHOUT_BOT = `import type { Mcsdk } from "./public.ts";

/** What \`mcsdk\` exposes of the SDK: all but \`bot\`, which this run has off. */
export const exposed = ({ bot: _bot, ...sdk }: Mcsdk): Omit<Mcsdk, "bot"> => Object.freeze(sdk);
`;

/** Copies the SDK's package file, readme and sources into `to`, the run's own SDK that the sandbox mounts as `/node_modules/mcsdk`; without `porcelain`, one that has no `bot`. */
const copySdk = (to: string, porcelain: boolean): void => {
	cpSync(SDK_SOURCE, to, { recursive: true, filter: (from) => from !== SDK_LIBRARIES });

	if (!porcelain) writeFileSync(join(to, "src", "porcelain.ts"), WITHOUT_BOT);
	openToAll(to);
};

/** The model aliases of `mcsdk.ai.generate` and of `mcsdk.ai.decide` (those on the TypeSafe decisions route), as the harness doc says them. */
const aliasesFact = (aliases: AiConfig["aliases"]): string => {
	const named = (decides: boolean) =>
		Object.entries(aliases)
			.filter(([, alias]) => (alias.route === "typesafeai") === decides)
			.map(([name]) => name)
			.join(", ") || "none";

	return `The model aliases for \`mcsdk.ai.generate\` are: ${named(false)}. For \`mcsdk.ai.decide\`: ${named(true)}.`;
};

/** The JPEG quality of the images the main loop's model gets, null when they are PNG or no main loop runs or frames are off. */
const jpegQualityOf = (aliases: AiConfig["aliases"], mainModel: string | null, options: Pick<RuntimeOptions, "frames" | "frameFormat">): number | null => {
	const route = mainModel === null ? undefined : aliases[mainModel]?.route;
	const format = route === undefined || options.frames === false ? undefined : frameFormatFor(route, options.frameFormat);

	return format?.kind === "jpeg" ? format.quality : null;
};

/**
 * Fills the workspace after seeding: the SDK's readme and the harness doc, with the run's helper reads, its model aliases, whether it has the state dump or `mcsdk.bot` off, whether it has the `act` tool, whether the agent
 * compacts its own context, its team and whether it has a library snapshot at `/library`, in `docs`; the `skills` and `notes` folders, and the example programs in `code` unless a seed gave one.
 */
const fillWorkspace = (
	workspace: string,
	reads: readonly HelperRead[],
	aliases: AiConfig["aliases"],
	stateDump: boolean,
	compacting: boolean,
	porcelain: boolean,
	frames: boolean,
	bashWaitMs: number,
	pacing: NudgePacing | undefined,
	act: boolean,
	team: Team | undefined,
	library: boolean,
): void => {
	const hasWiki = existsSync(join(workspace, WIKI_DIR));
	const readme = readFileSync(join(SDK_SOURCE, "README.md"), "utf8");

	writeFileSync(join(workspace, KNOWLEDGE_DIR, "README.md"), hasWiki ? readme.replace("\n## ", `\n${WIKI_POINTER}\n\n## `) : readme);
	const stateOff = stateDump ? "" : "\n## State\n\nThis run has the state lines off: bash answers and messages end with no `State:`.\n";
	const botOff = porcelain ? "" : "\n## `mcsdk.bot`\n\nThis run has `mcsdk.bot` off: `mcsdk` has no `bot`, and the README's `mcsdk.bot` section does not apply.\n";
	const framesOff = frames ? "" : `\n## Frames\n\n${FRAMES_OFF_DOC}\n`;
	const actDoc = act ? `\n${readFileSync(HARNESS_ACT_DOC, "utf8")}` : "";
	const compact = compacting ? `\n${readFileSync(HARNESS_COMPACT_DOC, "utf8")}` : "";

	const teamDoc =
		team === undefined
			? ""
			: `\n${readFileSync(HARNESS_TEAM_DOC, "utf8")}\nThe team: ${team.roster.map(({ name, outside }) => `${name}${name === team.player ? " (you)" : ""}${outside === true ? " (outside the game: directs the team, and speaks in chat as <" + name + ">)" : ""}`).join(", ")}.\n`;

	const libraryDoc = library ? `\n${readFileSync(HARNESS_LIBRARY_DOC, "utf8")}` : "";
	const bashWait = `\n## bash wait\n\nIn this run a bash call waits up to ${bashWaitMs / 1000} seconds for its command.\n`;

	const paced =
		pacing === undefined
			? ""
			: `\n## Nudge pacing\n\nIn this run, once your last ${pacing.after} replies in a row had no tool call, the message at a stop comes only after the stop has lasted ${pacing.waitMs / 1000} seconds; anything that arrives sooner starts your turn instead.\n`;

	writeFileSync(
		join(workspace, KNOWLEDGE_DIR, "HARNESS.md"),
		`${readFileSync(HARNESS_DOC, "utf8")}\n## Helper reads\n\n${helperReadsFact(reads)}\n\n## Model aliases\n\n${aliasesFact(aliases)}\n${bashWait}${paced}${stateOff}${botOff}${framesOff}${actDoc}${compact}${teamDoc}${libraryDoc}`,
	);

	for (const dir of KEPT_DIRS) mkdirSync(join(workspace, dir), { recursive: true });

	if (existsSync(join(workspace, CODE_DIR))) return;
	cpSync(CODE_TEMPLATE, join(workspace, CODE_DIR), { recursive: true });

	if (!porcelain) rmSync(join(workspace, CODE_DIR, BOT_EXAMPLE));
};

export class RuntimeFailed extends TaggedError("RuntimeFailed")<{ message: string }> {}

/** Runs a command as root of the containers' user namespace, where the workspace's files belong to the runtime: the launcher's `unshare`; a test may run it directly. */
export type Unshare = (command: readonly string[]) => Promise<Result<string, Refused>>;

/** The id and inputs label of the image a reference names: the launcher's `inspectImage`; a test may answer it directly. */
export type InspectImage = (image: ImageRef) => Promise<Result<ImageInfo, Refused>>;

/**
 * `aiConfig` is the host-side model table of `--ai-config`, unparsed; without it AI calls are refused. Its route credentials come from `env`.
 * `about` is what the manifest says of the run that the runtime cannot find out itself.
 * `rateLimitPolicy` bounds the waits of the run's rate-limit pause, and `onRateLimitGiveUp` hears when the pause was given up on.
 * `knowledgeSeed` names a directory, an earlier workspace, whose `docs` and `code` folders fill the workspace's own, copied as root of the containers' user namespace; without it `docs` starts with the SDK's readme alone and `code` with the example programs.
 * `spendCapUsd` caps what all the run's model calls cost, in US dollars at list prices: main turns, summaries, forks and the SDK's; the run has no cap without it.
 * `reads` is the run's helper allow-list, none when absent (`DEFAULT_READS` is what a run spec supplies), recorded in the manifest and enforced by the broker.
 * `host` is what the host record keeps of how the run was launched, for `reconcile`; without it the record names no bridge.
 */
export type RuntimeOptions = {
	runsRoot: string;
	run: string;
	image: ImageRef;
	port: GamePort;
	clock: Clock;
	about: RunAbout;
	aiConfig?: unknown;
	env?: NodeJS.ProcessEnv;
	unshare?: Unshare;
	inspectImage?: InspectImage;
	rateLimitPolicy?: RateLimitPolicy;
	onRateLimitGiveUp?: () => void;
	knowledgeSeed?: string;
	/** A generated game wiki (`tools/src/wiki.ts`), a directory, copied into the workspace as `wiki`; its sha256 goes in the manifest's `knowledge.wikiSha256`. Not used with `carriedWorkspace`, which keeps whatever its `wiki` was. */
	wikiDirectory?: string;
	/** The library the run starts with (ADR-0050): the git repository `repo` at `ref`, exported into the records and mounted read-only at `/library`; the manifest records the commit. */
	library?: RunLibrary;
	reads?: readonly HelperRead[];
	/** How far the height grid reaches, recorded in the manifest's switches (`gridAhead`, `gridOwnColumn`); the default's when left out. */
	gridReach?: GridReach;
	spendCapUsd?: number;
	/** How long a `bash` call waits before it answers `running`, in milliseconds; `BASH_WAIT_MS` unless given. The run's HARNESS.md states it. */
	bashWaitMs?: number;
	/** Nudge pacing (`openStops`), off unless given; the run's HARNESS.md states it. */
	nudgePacing?: NudgePacing;
	/** Whether the main loop ends bash results, deaths and nudges with the state, recorded in the manifest's switches. */
	stateDump?: boolean;
	/** Whether the run's `/node_modules/mcsdk` has `bot`, on unless false, recorded in the manifest's switches. */
	porcelain?: boolean;
	/** Whether agent code and the run's models may get images, the game's frames among them, on unless false (`frames.ts`), recorded in the manifest's switches. */
	frames?: boolean;
	/** Whether the main loop has the `act` tool (`act.ts`), off unless true, recorded in the manifest's switches and stated in HARNESS.md. */
	act?: boolean;
	/** How long the mod keeps the control session without a renewal, the same value the run's bridge port was given, recorded in the manifest's limits; unset is the default. */
	controlLeaseMs?: number;
	/** The most time the run may go without the bridge's control session, over all its control outages, before it fails (`control-outage.ts`), recorded in the manifest's limits. Runs leave it unset, which is `CONTROL_OUTAGE_MS`; tests shorten it. */
	controlOutageMs?: number;
	/** The format of the images the run's models get, in place of each route's (`frameFormatFor`); the main loop's is recorded in the manifest's switches. */
	frameFormat?: FrameSetting;
	host?: HostLaunch;
	/**
	 * The workspace of the run this one continues, copied whole as root of the containers' user namespace in place of a seed, its bash logs (`.bash`) and event log left out:
	 * the bash ids of the new run start again from 1. `knowledgeSeed` is not used with it.
	 */
	carriedWorkspace?: string;
	/** The team the run plays in: its roster is in the harness doc, and its shared folder is `/team` in the run's containers (`containerEnv`). */
	team?: Team;
};

/** The runtime of one run: its directory, the broker the sandbox's executions talk to, and what the main loop needs beside them. */
export type Runtime = {
	readonly layout: RunLayout;
	/** Resolves on permanent loss of the bridge session. It is not an action's uncertain receipt and cannot be retried. */
	readonly failure: Promise<RuntimeFailed>;
	readonly forks: Forks;
	readonly bashCalls: Broker["bashCalls"];
	recordForkParent(parent: string, fork: string): void;
	forkAnswer(fork: string, answer: Extract<RuntimeRequest, { kind: "fork.answer" }>["answer"]): Promise<void>;
	/** The run's event journal, as the broker keeps it. */
	readonly events: Pick<EventStream, "read">;
	/** The run's pause, for a rate limit or a control outage: paused once input is held back, until both are over. */
	readonly pause: RunPause;
	/** Hears each death once the broker handled it: its kept frame and the respawn press. One listener at a time; null stops it. The newest `KEPT_DEATH_FRAMES` deaths handled while none listens wait for the next. */
	readonly deaths: { listen(hear: ((death: Death) => void) | null): void };
	/** Hears how many programs are connected to the broker: at once, and again each time one connects or ends. One listener at a time; null stops it. */
	readonly executions: { listen(hear: ((live: number) => void) | null): void };
	/** The heartbeats the run's programs set: each firing, and how many one-shots are pending. They end when game input closes, and a continued run starts with none. */
	readonly heartbeats: Pick<Heartbeats, "listen">;
	/** What the newest frame shows a player, with the run's helper reads and the newest chat lines (`fairState`), and its text; null when the client has no frame or does not answer. */
	state(): Promise<StateDump | null>;
	/** The run's model table, for the main loop's own model; null without an AI configuration. */
	readonly ai: Pick<AiOptions, "aliases" | "models"> | null;
	/** What the run's model calls have cost, against its cap; `capped` resolves once the cap is reached. */
	readonly spend: RunSpend;
	/** Closes game input for the rest of the run, through the broker: the holder loses control, its keys are released, and every later game request is refused. Papercuts filed from then on are stamped `post-run`, and the pending heartbeats end. */
	closeGame(): Promise<void>;
	/** Writes a span or event of the main loop into the run's trace, through the broker. */
	trace(line: Extract<RuntimeRequest, { kind: "trace.write" }>["line"]): Promise<void>;
	/**
	 * Keeps a copy of the workspace in the records, stops the broker and finishes the manifest with `outcome` and the failed steps: `failures`, the caller's, and its own. Each step runs whatever became of the others.
	 * Answers every failure; a second call answers what the first did. Call it once nothing runs in the sandbox.
	 */
	stop(outcome?: Json, failures?: readonly StepFailure[]): Promise<StepFailure[]>;
};

const askRuntime = <K extends RuntimeRequest["kind"]>(socketPath: string, request: Extract<RuntimeRequest, { kind: K }>): Promise<Result<RuntimeResults[K], RuntimeFailed>> =>
	new Promise((answered) => {
		const socket = createConnection(socketPath);
		let text = "";

		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("error", (error) => answered(Result.err(new RuntimeFailed({ message: `runtime socket: ${String(error)}` }))));
		socket.on("data", (chunk: string) => {
			text += chunk;

			if (!text.includes("\n")) return;
			socket.end();
			const response = JSON.parse(text.slice(0, text.indexOf("\n")));

			answered(response.ok ? Result.ok(response.result) : Result.err(new RuntimeFailed({ message: `${request.kind}: ${response.error.message}` })));
		});
	});

/**
 * Starts a run: makes its directory and writes its manifest, takes the game's control session and starts the broker.
 * Nothing holds control until an execution takes it with `control.take`.
 */
export const startRuntime = async (options: RuntimeOptions): Promise<Result<Runtime, RuntimeFailed>> => {
	const layout = runLayout(options.runsRoot, options.run);
	const fail = (message: string) => Result.err(new RuntimeFailed({ message }));

	const made = Result.try(() => {
		for (const dir of [layout.dir, ...(options.carriedWorkspace === undefined ? [layout.workspace] : []), layout.control, layout.records, layout.blobs]) mkdirSync(dir, { mode: 0o700 });
		copySdk(layout.sdk, options.porcelain !== false);
		const bundle = libraryBundle(join(options.runsRoot, LIBRARY_STORE));

		symlinkSync(bundle.path, layout.libraries);

		return bundle;
	});

	if (made.isErr()) return fail(`cannot make the run directory ${layout.dir}: ${String(made.error)}`);
	let host: HostRecord = { ...(options.host ?? { bridge: null, liveevalSet: null }), pid: process.pid, pidStart: processStart(process.pid), containers: runLabel(layout.dir), controlSession: null };

	writeHostRecord(layout.host, host);
	const unshareCommand: Unshare = options.unshare ?? ((command) => unshare(command));

	const seeded =
		options.carriedWorkspace === undefined
			? options.knowledgeSeed === undefined
				? Result.try(() => prepareKnowledge(layout.workspace, null))
				: (await unshareCommand([process.execPath, KNOWLEDGE, resolve(options.knowledgeSeed), layout.workspace])).andThen((text) => Result.try(() => String(JSON.parse(text))))
			: (await unshareCommand([process.execPath, COPY_TREE, resolve(options.carriedWorkspace), layout.workspace])).andThen(() =>
					Result.try(() => {
						for (const left of [".bash", EVENT_LOG]) rmSync(join(layout.workspace, left), { recursive: true, force: true });

						return null;
					}),
				);

	if (seeded.isErr())
		return fail(
			options.carriedWorkspace === undefined
				? `cannot make the seeded folders ${options.knowledgeSeed === undefined ? "" : `from the seed ${options.knowledgeSeed}: `}${String(seeded.error)}`
				: `cannot carry the workspace ${options.carriedWorkspace}: ${String(seeded.error)}`,
		);
	const seedSha256 = seeded.value;

	const wikiSeeded =
		options.carriedWorkspace !== undefined || options.wikiDirectory === undefined
			? Result.ok(null)
			: (await unshareCommand([process.execPath, KNOWLEDGE, "--wiki", resolve(options.wikiDirectory), layout.workspace])).andThen((text) => Result.try(() => String(JSON.parse(text))));

	if (wikiSeeded.isErr()) return fail(`cannot copy the wiki ${options.wikiDirectory}: ${String(wikiSeeded.error)}`);
	const wikiSha256 = wikiSeeded.value;

	const library = options.library;
	const exported = library === undefined ? undefined : exportRunLibrary(library.repo, library.ref, layout.runLibrary);

	if (exported?.isErr() === true) return fail(`cannot give the run its library: ${exported.error.message}`);
	const libraryCommit = exported?.unwrap();
	const { aiConfig, about, team } = options;
	const config = aiConfig === undefined ? undefined : isAiConfig(aiConfig) ? aiConfig : null;

	const filled = Result.try(() =>
		fillWorkspace(
			layout.workspace,
			options.reads ?? [],
			config?.aliases ?? {},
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

	if (filled.isErr()) return fail(`cannot fill the workspace ${layout.workspace}: ${String(filled.error)}`);
	const inspected = await (options.inspectImage ?? ((image) => inspectImage(image)))(options.image);

	const knowledge: Manifest["knowledge"] = { seedSha256 };

	if (wikiSha256 !== null) knowledge.wikiSha256 = wikiSha256;

	if (libraryCommit !== undefined) knowledge.libraryCommit = libraryCommit;

	let manifest: Manifest = {
		schemaVersion: MANIFEST_VERSION,
		run: options.run,
		traceSchema: TRACE_SCHEMA,
		status: "running",
		startedAt: new Date().toISOString(),
		endedAt: null,
		harness: about.harness,
		code: codeRevision(),
		versions: hostVersions(options.image, inspected.isOk() ? inspected.value.id : null, made.value),
		set: about.set,
		knowledge,
		switches: {
			heightGrid: options.reads?.includes("heightGrid") ?? false,
			crosshair: options.reads?.includes("crosshair") ?? false,
			entities: options.reads?.includes("entities") ?? false,
			visibleSurfaces: options.reads?.includes("visibleSurfaces") ?? false,
			subtitles: options.reads?.includes("subtitles") ?? false,
			screenCues: options.reads?.includes("screenCues") ?? false,
			itemNames: options.reads?.includes("itemNames") ?? false,
			coordinates: options.reads?.includes("coordinates") ?? false,
			around: options.reads?.includes("around") ?? false,
			gridAhead: (options.gridReach ?? DEFAULT_GRID_REACH).ahead,
			gridOwnColumn: (options.gridReach ?? DEFAULT_GRID_REACH).ownColumn,
			pngLevel: null,
			stateDump: options.stateDump ?? false,
			porcelain: options.porcelain !== false,
			frames: options.frames !== false,
			jpegFrameQuality: jpegQualityOf(config?.aliases ?? {}, about.mainModel, options),
			act: options.act === true,
		},
		models: config?.aliases ?? {},
		mainModel: about.mainModel,
		limits: {
			resources: RESOURCE_LIMITS,
			...aiLimits(config ?? undefined),
			spendCapUsd: options.spendCapUsd ?? null,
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

	const finish = (outcome: Json, stopFailures: readonly StepFailure[] = []): void => {
		manifest = { ...manifest, status: "finished", endedAt: new Date().toISOString(), outcome, stopFailures };
		writeManifest(layout.manifest, manifest);
	};

	writeManifest(layout.manifest, manifest);

	const failed = (message: string) => {
		finish({ failed: message });

		return fail(message);
	};

	const stale = inspected.isOk() ? staleImageRefusal(options.image, inspected.value.inputs, checkoutImageInputs()) : null;

	if (stale !== null) return failed(stale);
	const trace = openTraceFile(layout.trace, layout.workspace);

	if (trace.isErr()) return failed(trace.error.message);

	let asked = 0;
	let stopping: Promise<StepFailure[]> | null = null;
	const id = (): string => `rt${++asked}`;

	// SAFETY: adding the id to a request of kind K without its id gives back a request of kind K; the spread of a union loses that pairing.
	/** Asks the broker on its runtime socket; refused until the broker listens. */
	const ask = <K extends RuntimeRequest["kind"]>(request: Omit<Extract<RuntimeRequest, { kind: K }>, "id">) =>
		askRuntime<K>(layout.runtimeSocket, { id: id(), ...request } as Extract<RuntimeRequest, { kind: K }>);

	const pause = openRunPause(options.clock);
	const heartbeats = openHeartbeats(options.clock, pause);
	/** Why input is held back now: the run is paused while a rate-limit wait or a control outage, or both, go on. Changes are made one at a time, in order. */
	const holding = new Set<"rate-limit" | "control">();
	let holdSteps: Promise<unknown> = Promise.resolve();

	const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
		const next = holdSteps.then(step);
		holdSteps = next.catch(() => undefined);

		return next;
	};

	/** Holds input back for `why`, and answers whether it is held back. */
	const holdInput = (why: "rate-limit" | "control"): Promise<boolean> =>
		inTurn(async () => {
			if (holding.size === 0) {
				const answered = await ask<"control.pause">({ kind: "control.pause" });

				if (answered.isErr()) return false;
				pause.pause();
			}

			holding.add(why);

			return true;
		});

	const releaseInput = (why: "rate-limit" | "control"): Promise<void> =>
		inTurn(async () => {
			if (!holding.delete(why) || holding.size > 0) return;
			await ask<"control.resume">({ kind: "control.resume" });
			pause.resume();
		});

	const rateLimits = runRateLimits(
		layout.rateLimits,
		{
			pause: () => holdInput("rate-limit"),
			resume: () => releaseInput("rate-limit"),
			giveUp: () => options.onRateLimitGiveUp?.(),
		},
		options.rateLimitPolicy,
	);

	const spend = createRunSpend(options.spendCapUsd ?? Infinity);

	const aiOptions = Result.try(() => {
		if (config === null) throw new Error("invalid AI config");

		if (config === undefined) return null;
		const configured = configuredAiOptions(config, layout.records, rateLimits.fetchAs, options.env, undefined, spend, options.run);

		return options.frames === false ? { ...configured, models: imageFree(configured.models) } : configured;
	});

	if (aiOptions.isErr()) {
		trace.value.close();

		return failed("the AI configuration or route credentials are invalid");
	}

	const eventLog = Result.try(() => openEventLog(layout.events));

	if (eventLog.isErr()) {
		trace.value.close();

		return failed(`cannot open the event log ${layout.events}: ${String(eventLog.error)}`);
	}

	/** The control outage the run gave up on, which fails it. */
	let controlLoss: (ControlLoss & { pausedMs: number; gaveUp: GiveUp }) | null = null;
	let inputClosed = false;
	const failure = Promise.withResolvers<RuntimeFailed>();
	let stopped = false;
	const game = new Game(options.port, options.clock, eventLog.value.append, options.frames !== false);

	/** A time on the run's clock, which need not be the wall clock (the system clock counts from the process's start), as a UTC timestamp. */
	const utc = (at: number): string => new Date(Date.now() - options.clock.now() + at).toISOString();

	const traceEvent = (name: string, at: number, status: "ok" | "error", attrs: Record<string, Json>): void => {
		const time = utc(at);
		trace.value.write({ run: options.run, execution: null, span: spanId(), parent: null, kind: "event", name, start: time, end: time, status, attrs });
	};

	const outages = controlOutages(
		options.clock,
		{
			hold: () => holdInput("control"),
			release: () => releaseInput("control"),
			retake: async (loss) => {
				const taken = await game.retake(loss.session);

				if (taken.isErr()) return "failed";

				if (taken.value === "taken") {
					host = { ...host, controlSession: game.controlSession };
					writeHostRecord(layout.host, host);
				}

				return taken.value;
			},
			closed: () => inputClosed || stopping !== null,
			began: (loss) => appendPauseLine(layout.rateLimits, { kind: "control-lost", reason: loss.reason, session: loss.session, expires_at: loss.expiresAt === null ? null : utc(loss.expiresAt) }),
			regained: (loss, pausedMs) => {
				appendPauseLine(layout.rateLimits, { kind: "control-regained", paused_ms: Math.round(pausedMs) });

				if (stopping === null) traceEvent("control.regained", options.clock.now(), "ok", { lostAt: utc(loss.at), pausedMs: Math.round(pausedMs), session: game.controlSession });
			},
			gaveUp: (loss, pausedMs, why) => {
				if (why !== "unheld" && why !== "keeper") appendPauseLine(layout.rateLimits, { kind: "control-give-up", paused_ms: Math.round(pausedMs) });

				if (why === "closed") return;
				controlLoss = { ...loss, pausedMs: Math.round(pausedMs), gaveUp: why };
				failure.resolve(new RuntimeFailed({ message: controlLostMessage(controlLoss) }));
			},
		},
		options.controlOutageMs,
	);

	options.port.listenControlLoss?.((loss) => {
		if (stopped) return;
		traceEvent("control.lost", loss.at, "error", { ...loss, afterInputClosed: inputClosed });

		if (!inputClosed) void outages.lost(loss);
	});

	const started = await game.start();

	if (started.isErr()) {
		trace.value.close();
		eventLog.value.close();

		return failed(`the game's control session: ${started.error.message}`);
	}

	host = { ...host, controlSession: game.controlSession };
	writeHostRecord(layout.host, host);

	// SAFETY: workspace-image.ts prints one ImageRead as JSON.
	const images = createImages(async (path) =>
		(await unshareCommand([process.execPath, WORKSPACE_IMAGE, layout.workspace, path]))
			.andThen((text) => Result.try(() => JSON.parse(text) as ImageRead))
			.unwrapOr<ImageRead>({ ok: false, reason: "unreadable" }),
	);

	const forks = createForks();
	let hearDeath: ((death: Death) => void) | null = null;
	let liveExecutions = 0;
	let hearExecutions: ((live: number) => void) | null = null;
	let unheard: Death[] = [];

	const onDeath = (death: Death): void => {
		if (hearDeath === null) unheard = [...unheard, death].slice(-KEPT_DEATH_FRAMES);
		else hearDeath(death);
	};

	const ai = aiOptions.value === null ? undefined : createAi({ ...aiOptions.value, images, spend, frames: options.frames !== false, frameFormat: options.frameFormat });

	const blob = (text: string): string => writeBlob(layout.blobs, text);

	/** Appends a report to the papercut log, in the records, which nothing in the sandbox can read. */
	const papercut: BrokerOptions["papercut"] = (report, stamp, claimed) =>
		appendFileSync(
			layout.papercuts,
			`${JSON.stringify({ schemaVersion: PAPERCUT_LINE_VERSION, stamp: { run: options.run, ...stamp, sdk: sdkVersion(), at: new Date().toISOString() }, claimed, report: { ...report, reproduce: report.reproduce ?? null } } satisfies PapercutLine)}\n`,
			{ mode: 0o600 },
		);

	const broker = await startBroker({
		reads: options.reads,
		forks,
		images,
		papercut,
		heartbeats,
		deaths: { onDeath },
		onExecutions: (live) => {
			liveExecutions = live;
			hearExecutions?.(live);
		},
		ai,
		blob,
		run: options.run,
		socketPath: layout.socket,
		forkSocketPath: layout.forkSocket,
		runtimeSocketPath: layout.runtimeSocket,
		trace: trace.value,
		game,
	});

	if (broker.isErr()) {
		const closed = await runSteps([
			{ name: "game", run: () => game.close() },
			{ name: "trace", run: () => trace.value.close() },
			{ name: "event log", run: () => eventLog.value.close() },
		]);

		return failed([broker.error.message, ...closed.map(({ step, message }) => `${step}: ${message}`)].join("; "));
	}

	const writeTrace: Runtime["trace"] = async (line) => {
		const written = await ask<"trace.write">({ kind: "trace.write", line });

		if (written.isErr()) console.error(`runtime: ${written.error.message}`);
	};

	/** Copies the workspace into the records once nothing runs in it, as the runtime's user, through the containers' user namespace. */
	const saveWorkspace = async (): Promise<void> => {
		const at = new Date().toISOString();
		const copied = await unshareCommand([process.execPath, COPY_TREE, layout.workspace, layout.savedWorkspace]);
		const skipped = copied.andThen((text) => Result.try(() => JSON.parse(text)));

		await writeTrace({
			execution: null,
			span: spanId(),
			parent: null,
			kind: "event",
			name: "workspace.saved",
			start: at,
			end: new Date().toISOString(),
			status: skipped.isOk() ? "ok" : "error",
			attrs: skipped.isOk() ? { skipped: skipped.value } : { error: skipped.error.message },
		});
	};

	return Result.ok({
		layout,
		failure: failure.promise,
		forks,
		bashCalls: broker.value.bashCalls,
		recordForkParent: broker.value.recordForkParent,
		forkAnswer: async (fork, answer) => {
			await ask<"fork.answer">({ kind: "fork.answer", fork, answer });
		},
		events: game.events,
		pause,
		deaths: {
			listen: (hear) => {
				hearDeath = hear;

				if (hear === null) return;

				for (const death of unheard) hear(death);
				unheard = [];
			},
		},
		executions: {
			listen: (hear) => {
				hearExecutions = hear;
				hear?.(liveExecutions);
			},
		},
		heartbeats,
		state: () => game.state(options.reads ?? []),
		ai: aiOptions.value,
		spend,
		closeGame: async () => {
			const closed = await ask<"control.close">({ kind: "control.close" });

			if (closed.isErr()) throw closed.error;
			inputClosed = true;
			heartbeats.end();
		},
		trace: writeTrace,
		stop: (outcome = null, failures = []) =>
			(stopping ??= (async () => {
				const own = await runSteps([
					{ name: "heartbeats", run: heartbeats.end },
					{ name: "workspace copy", run: saveWorkspace },
					{ name: "broker", run: broker.value.stop },
					{ name: "trace", run: () => trace.value.close() },
					{ name: "event log", run: () => eventLog.value.close() },
				]);

				const all = [...failures, ...own];
				stopped = true;
				const loss = controlLoss;
				const finalOutcome = loss === null ? outcome : { failed: controlLostMessage(loss), infrastructure: { kind: "control-lost", ...loss } };
				const written = await runSteps([{ name: "manifest", run: () => finish(finalOutcome, all) }]);

				return [...all, ...written];
			})()),
	});
};
