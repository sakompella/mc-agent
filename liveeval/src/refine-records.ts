import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Schema } from "effect";
import { filesBelow } from "./library-files.ts";
import { CHECKOUT, runSdk, type SkillSdk } from "./skill-checks.ts";

/** What the library's harvest and refine steps (ADR-0050) read of a run: what its players saw, did and wrote, the score as a label, and the files its agents left for later runs. */

/** How much of a player's workspace (its own notes and programs) and of a team's chat and shared folder a request carries, in characters. */
const WORKSPACE_CHARS = 40_000;

const FILE_CHARS = 6_000;

const TEAM_CHARS = 40_000;

/** The evaluator's outcome of a player's run as the refine step gives it to the model: a label the agent never saw. */
const Outcome = Schema.Struct({
	outcome: Schema.optionalKey(Schema.String),
	validity: Schema.optionalKey(Schema.Struct({ status: Schema.optionalKey(Schema.String) })),
	verifier: Schema.optionalKey(
		Schema.Struct({
			done: Schema.optionalKey(Schema.Boolean),
			end: Schema.optionalKey(Schema.String),
			time_to_done_s: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			milestones: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
			deaths: Schema.optionalKey(Schema.Number),
			bench: Schema.optionalKey(Schema.Struct({ total: Schema.optionalKey(Schema.Number), player: Schema.optionalKey(Schema.NullOr(Schema.Json)) })),
		}),
	),
	usage: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cost_usd: Schema.optionalKey(Schema.NullOr(Schema.Number)) }))),
	agent: Schema.optionalKey(Schema.Struct({ models: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })),
});

/** The parts of a player's `run.json` (`liveeval/src/run-record.ts`) the refine step reads. */
const PlayerRunFile = Schema.Struct({
	...Outcome.fields,
	task: Schema.optionalKey(Schema.Struct({ id: Schema.optionalKey(Schema.String), objective: Schema.optionalKey(Schema.String) })),
	trial: Schema.optionalKey(Schema.Struct({ run_id: Schema.optionalKey(Schema.String) })),
	spec: Schema.optionalKey(Schema.Struct({ play: Schema.optionalKey(Schema.Struct({ template: Schema.optionalKey(Schema.String) })) })),
	files: Schema.optionalKey(Schema.Struct({ agent_manifest: Schema.optionalKey(Schema.String), conversation: Schema.optionalKey(Schema.String) })),
	description: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({ agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ knowledge: Schema.optionalKey(Schema.NullOr(Schema.Struct({ libraryCommit: Schema.optionalKey(Schema.String) }))) }))) }),
		),
	),
});

/** The parts of a team's `team.json` the refine step reads. */
const TeamFile = Schema.Struct({ score: Schema.optionalKey(Schema.Json), players: Schema.optionalKey(Schema.Array(Schema.Struct({ run_id: Schema.String }))) });

/** A line of a team run's chat log, `chat.jsonl`: the game chat the players wrote. */
const ChatLine = Schema.Struct({ time: Schema.String, from: Schema.String, text: Schema.String });

const PapercutReport = Schema.Struct({ report: Schema.Struct({ summary: Schema.String, expected: Schema.String, happened: Schema.String }) });

/** What one player's run left that the refine step reads: what its agent saw and did, and the evaluator's outcome as a label. */
export type PlayerRecords = {
	readonly run: string;
	readonly objective: string;
	readonly task: string;
	/** The template the world was copied from, for a bench run; null for a world made fresh. */
	readonly template: string | null;
	readonly outcome: typeof Outcome.Type;
	readonly conversation: string;
	readonly papercuts: readonly string[];
	/** The files of its workspace the agent wrote: its notes, and its programs that are not the examples as given. */
	readonly written: ReadonlyArray<{ readonly path: string; readonly text: string }>;
	/** The library commit the run started with, if it had one. */
	readonly libraryCommit: string | null;
	/** The files its agent left for later runs in `/work/skills` and `/work/notes`. */
	readonly left: readonly Candidate[];
	/** The SDK its run used, from its records; null when they lack it. */
	readonly sdk: SkillSdk | null;
};

/** A run as the refine step reads it: its players, and for a team run the team score, the game chat and the shared folder, players' own folders (`/team/home/NAME`) included. */
export type RunRecords = {
	readonly run: string;
	readonly players: readonly PlayerRecords[];
	readonly team: { readonly score: Schema.Json; readonly chat: string; readonly shared: ReadonlyArray<{ readonly path: string; readonly text: string }>; readonly left: readonly Candidate[] } | null;
};

/** A file a run's agent left for later runs: where it was in the run, the run it came from, its text, and for a program the SDK its run used (null: this checkout's). */
export type Candidate = { readonly from: string; readonly run: string; readonly text: string; readonly sdk: SkillSdk | null };

const readAs = <S extends Schema.Codec<unknown, unknown>>(schema: S, file: string): S["Type"] => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(readFileSync(file, "utf8"));

/** The text files below `root`, each cut at `FILE_CHARS`, until `budget` characters; binary files and those `skip` names are left out. */
const textFiles = (root: string, budget: number, skip: (path: string, content: string) => boolean = () => false): Array<{ path: string; text: string }> => {
	const out: Array<{ path: string; text: string }> = [];
	let left = budget;

	for (const path of filesBelow(root)) {
		if (left <= 0 || statSync(join(root, path)).size > 1_000_000) continue;
		const content = readFileSync(join(root, path), "utf8");

		if (content.includes("\u0000") || skip(path, content)) continue;
		const cut = content.length > FILE_CHARS ? `${content.slice(0, FILE_CHARS)}\n[${content.length - FILE_CHARS} more characters cut]` : content;

		out.push({ path, text: cut });
		left -= cut.length;
	}

	return out;
};

const CODE_TEMPLATE = join(CHECKOUT, "sandbox", "code-template");

/** The text files below `root`, whole, as files `run` left, each named `prefix/PATH`; its programs written against `sdk`. */
const leftIn = (root: string, prefix: string, run: string, sdk: SkillSdk | null): Candidate[] =>
	filesBelow(root).flatMap((path) => {
		if (statSync(join(root, path)).size > 100_000) return [];
		const text = readFileSync(join(root, path), "utf8");

		return text.includes("\u0000") ? [] : [{ from: `${prefix}/${path}`, run, text, sdk }];
	});

const DOCS_GIVEN = new Set(["README.md", "HARNESS.md"]);

/** The files of a workspace its agent wrote, each named by its place in the sandbox: its notes, its skills, and its docs and programs that are not as given. */
const writtenIn = (workspace: string): Array<{ path: string; text: string }> => {
	const given = (path: string, content: string): boolean => existsSync(join(CODE_TEMPLATE, path)) && readFileSync(join(CODE_TEMPLATE, path), "utf8") === content;

	return [
		...textFiles(join(workspace, "docs"), WORKSPACE_CHARS / 2, (path) => DOCS_GIVEN.has(path)).map((file) => ({ ...file, path: `/work/docs/${file.path}` })),
		...textFiles(join(workspace, "code"), WORKSPACE_CHARS / 2, given).map((file) => ({ ...file, path: `/work/code/${file.path}` })),
		...textFiles(join(workspace, "skills"), WORKSPACE_CHARS / 2).map((file) => ({ ...file, path: `/work/skills/${file.path}` })),
		...textFiles(join(workspace, "notes"), WORKSPACE_CHARS / 2).map((file) => ({ ...file, path: `/work/notes/${file.path}` })),
	];
};

/** The papercuts an agent filed, one line each; none when it filed none. */
const papercutsIn = (file: string): string[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.flatMap((line) => (line.trim() === "" ? [] : [Schema.decodeUnknownSync(Schema.fromJsonString(PapercutReport))(line).report]))
				.map((report) => `${report.summary}: expected ${report.expected}; happened ${report.happened}`)
		: [];

/** The outcome of `record` as the model gets it: the bench score's total and player share, without the rest of the bench record. */
const outcomeOf = (record: typeof PlayerRunFile.Type): typeof Outcome.Type => {
	const bench = record.verifier?.bench;

	return {
		outcome: record.outcome,
		validity: record.validity,
		verifier: record.verifier === undefined ? undefined : { ...record.verifier, bench: bench === undefined ? undefined : { total: bench.total, player: bench.player } },
		usage: record.usage,
		agent: record.agent,
	};
};

/** The player's conversation, which `run.json` names; empty when it names none or the file is gone. */
const conversationOf = (runDir: string, record: typeof PlayerRunFile.Type): string => {
	const file = record.files?.conversation === undefined ? null : resolve(runDir, record.files.conversation);

	return file !== null && existsSync(file) ? readFileSync(file, "utf8") : "";
};

/** What the agent's run directory `records` holds (null when `run.json` names none): the papercuts it filed, what it wrote in its workspace and left for later runs, and its SDK. */
const fromAgentRecords = (records: string | null, run: string): Pick<PlayerRecords, "papercuts" | "written" | "left" | "sdk"> => {
	if (records === null) return { papercuts: [], written: [], left: [], sdk: null };
	const workspace = join(records, "workspace");
	const sdk = runSdk(records);

	return {
		papercuts: papercutsIn(join(records, "papercut.jsonl")),
		written: writtenIn(workspace),
		left: [...leftIn(join(workspace, "skills"), "/work/skills", run, sdk), ...leftIn(join(workspace, "notes"), "/work/notes", run, sdk)],
		sdk,
	};
};

/** One player's records from its run directory under `logs/runs`, and its agent's run directory, which `run.json` names. */
export const readPlayer = (runDir: string): PlayerRecords => {
	const record = readAs(PlayerRunFile, join(runDir, "run.json"));
	const manifest = record.files?.agent_manifest === undefined ? null : resolve(runDir, record.files.agent_manifest);
	const run = record.trial?.run_id ?? basename(runDir);

	return {
		run,
		objective: record.task?.objective ?? "",
		task: record.task?.id ?? "",
		template: record.spec?.play?.template ?? null,
		outcome: outcomeOf(record),
		conversation: conversationOf(runDir, record),
		libraryCommit: record.description?.agent?.knowledge?.libraryCommit ?? null,
		...fromAgentRecords(manifest === null ? null : dirname(manifest), run),
	};
};

/** A run's records from its directory under `logs/runs`: a team run's (`team.json`) has every player's, the chat log and the shared folder. */
export const readRun = (runDir: string): RunRecords => {
	const teamFile = join(runDir, "team.json");

	if (!existsSync(teamFile)) return { run: basename(runDir), players: [readPlayer(runDir)], team: null };
	const team = readAs(TeamFile, teamFile);
	const ids = (team.players ?? []).map((player) => player.run_id);
	const chatFile = join(runDir, "chat.jsonl");

	const chat = existsSync(chatFile)
		? readFileSync(chatFile, "utf8")
				.split("\n")
				.flatMap((line) => (line.trim() === "" ? [] : [Schema.decodeUnknownSync(Schema.fromJsonString(ChatLine))(line)]))
				.map((line) => `${line.time} ${line.from}: ${line.text}`)
				.join("\n")
		: "";

	const players = ids.flatMap((id) => (existsSync(join(dirname(runDir), id, "run.json")) ? [readPlayer(join(dirname(runDir), id))] : []));

	return {
		run: basename(runDir),
		players,
		team: {
			score: team.score ?? null,
			chat: chat.slice(-TEAM_CHARS / 2),
			shared: textFiles(join(runDir, "shared"), TEAM_CHARS / 2),
			left: ["tools", "notes", "home"].flatMap((dir) => leftIn(join(runDir, "shared", dir), `/team/${dir}`, basename(runDir), players[0]?.sdk ?? null)),
		},
	};
};
