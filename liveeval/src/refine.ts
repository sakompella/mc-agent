import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Context, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/**
 * The library's refine step (ADR-0050): after a run, a model reads what the run's players saw, did and wrote, the score as a label, and the library as it is, and proposes at most
 * `MAX_EDITS` small edits (add, update or remove one learning or skill, each with evidence). A script checks each edit: its path and size, that its evidence names a run it was
 * given, the fairness lint, and for a skill that it type-checks against the SDK. The accepted edits, the regenerated index and a line of the refine log become one commit of the
 * library's repository, whose message names the runs; rollback is `git revert`.
 */

const CHECKOUT = resolve(import.meta.dir, "..", "..");

/** The most edits one refine applies; the model is asked for no more, and any past it are refused. */
export const MAX_EDITS = 8;

/** The most a learning may hold, in lines and characters, and a skill. */
export const LEARNING_LIMITS = { lines: 40, chars: 3000 } as const;

export const SKILL_LIMITS = { lines: 200, chars: 10_000 } as const;

/** The most files the library may hold; an add past it is refused. */
export const MAX_ENTRIES = 80;

/** How much of the players' conversations, in characters, one refine request carries in all; each player gets an equal share, cut in the middle. */
const CONVERSATION_CHARS = 600_000;

/** How much of a player's workspace (its own notes and programs) and of a team's chat and shared folder a request carries, in characters. */
const WORKSPACE_CHARS = 40_000;

const FILE_CHARS = 6_000;

const TEAM_CHARS = 40_000;

/** The refine log, in the library's repository but never given to a run. */
const LOG = "refine/history.jsonl";

const LEARNING_PATH = /^learnings\/[a-z0-9][a-z0-9-]{0,60}\.md$/;

const SKILL_PATH = /^skills\/[a-z0-9][a-z0-9-]{0,60}\.ts$/;

export class RefineFailed extends Schema.TaggedError<RefineFailed>()("RefineFailed", { reason: Schema.String }) {
	override get message(): string {
		return `refine: ${this.reason}`;
	}
}

const failed = (reason: string): RefineFailed => new RefineFailed({ reason });

const Evidence = Schema.Struct({ run: Schema.String, what: Schema.String });

export type Evidence = typeof Evidence.Type;

const Edit = Schema.Struct({
	op: Schema.Literals(["add", "update", "remove"]),
	path: Schema.String,
	description: Schema.optionalKey(Schema.String),
	run: Schema.optionalKey(Schema.String),
	prints: Schema.optionalKey(Schema.String),
	content: Schema.optionalKey(Schema.String),
	evidence: Schema.Array(Evidence),
	reason: Schema.String,
});

export type Edit = typeof Edit.Type;

const Proposal = Schema.Struct({ edits: Schema.Array(Edit) });

/** The model the refine step asks: one request, the system prompt and the evidence, answered with its text. */
export class RefineModel extends Context.Service<RefineModel, { readonly name: string; ask(system: string, user: string): Effect.Effect<string, RefineFailed> }>()("liveeval/RefineModel") {
	/** A Claude model on the `anthropic` route of the root `.env` (ADR-0007), with adaptive thinking at `effort`. */
	static readonly anthropic = (baseUrl: string, key: Redacted.Redacted<string>, model: string, effort: string): Layer.Layer<RefineModel, never, HttpClient.HttpClient> =>
		Layer.effect(
			RefineModel,
			Effect.gen(function* () {
				const client = yield* HttpClient.HttpClient;
				const Answer = Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })) });

				const ask = (system: string, user: string): Effect.Effect<string, RefineFailed> =>
					HttpClientRequest.post(`${baseUrl.replace(/\/+$/, "")}/v1/messages`).pipe(
						HttpClientRequest.setHeaders({ "x-api-key": Redacted.value(key), "anthropic-version": "2023-06-01" }),
						HttpClientRequest.bodyJsonUnsafe({
							model,
							max_tokens: 32_000,
							thinking: { type: "adaptive" },
							output_config: { effort },
							system,
							messages: [{ role: "user", content: user }],
						}),
						client.execute,
						Effect.flatMap(HttpClientResponse.filterStatusOk),
						Effect.flatMap(HttpClientResponse.schemaBodyJson(Answer)),
						Effect.map((reply) => reply.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("")),
						Effect.timeoutOrElse({ duration: Duration.minutes(15), orElse: () => Effect.fail(failed(`${model} did not answer in 15 minutes`)) }),
						Effect.mapError((error) => (error instanceof RefineFailed ? error : failed(`${model}: ${error._tag}: ${error.message}`))),
					);

				return RefineModel.of({ name: `anthropic/${model}@${effort}`, ask });
			}),
		);
}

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
	usage: Schema.optionalKey(Schema.NullOr(Schema.Struct({ cost_usd: Schema.optionalKey(Schema.Number) }))),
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

/** A line of a team run's chat log, `chat.jsonl`: the game chat the players and the director wrote. */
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
};

/** A run as the refine step reads it: its players, and for a team run the team score, the game chat and the shared folder, players' own folders (`/team/home/NAME`) included. */
export type RunRecords = {
	readonly run: string;
	readonly players: readonly PlayerRecords[];
	readonly team: { readonly score: Schema.Json; readonly chat: string; readonly shared: ReadonlyArray<{ readonly path: string; readonly text: string }> } | null;
};

const readAs = <S extends Schema.Codec<unknown, unknown>>(schema: S, file: string): S["Type"] => Schema.decodeUnknownSync(Schema.fromJsonString(schema))(readFileSync(file, "utf8"));

const filesBelow = (root: string): string[] =>
	existsSync(root)
		? readdirSync(root, { recursive: true, withFileTypes: true })
				.flatMap((entry) => (entry.isFile() ? [relative(root, join(entry.parentPath, entry.name))] : []))
				.sort()
		: [];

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

const DOCS_GIVEN = new Set(["README.md", "HARNESS.md"]);

/** One player's records from its run directory under `logs/runs`, and its agent's run directory, which `run.json` names. */
export const readPlayer = (runDir: string): PlayerRecords => {
	const record = readAs(PlayerRunFile, join(runDir, "run.json"));
	const manifest = record.files?.agent_manifest === undefined ? null : resolve(runDir, record.files.agent_manifest);
	const conversation = record.files?.conversation === undefined ? null : resolve(runDir, record.files.conversation);
	const records = manifest === null ? null : dirname(manifest);
	const papercutFile = records === null ? null : join(records, "papercut.jsonl");
	const workspace = records === null ? null : join(records, "workspace");
	const given = (path: string, content: string): boolean => existsSync(join(CODE_TEMPLATE, path)) && readFileSync(join(CODE_TEMPLATE, path), "utf8") === content;

	const written =
		workspace === null
			? []
			: [
					...textFiles(join(workspace, "docs"), WORKSPACE_CHARS / 2, (path) => DOCS_GIVEN.has(path)).map((file) => ({ ...file, path: `/work/docs/${file.path}` })),
					...textFiles(join(workspace, "code"), WORKSPACE_CHARS / 2, given).map((file) => ({ ...file, path: `/work/code/${file.path}` })),
				];

	const bench = record.verifier?.bench;

	return {
		run: record.trial?.run_id ?? basename(runDir),
		objective: record.task?.objective ?? "",
		task: record.task?.id ?? "",
		template: record.spec?.play?.template ?? null,
		outcome: {
			outcome: record.outcome,
			validity: record.validity,
			verifier: record.verifier === undefined ? undefined : { ...record.verifier, bench: bench === undefined ? undefined : { total: bench.total, player: bench.player } },
			usage: record.usage,
			agent: record.agent,
		},
		conversation: conversation !== null && existsSync(conversation) ? readFileSync(conversation, "utf8") : "",
		papercuts:
			papercutFile !== null && existsSync(papercutFile)
				? readFileSync(papercutFile, "utf8")
						.split("\n")
						.flatMap((line) => (line.trim() === "" ? [] : [Schema.decodeUnknownSync(Schema.fromJsonString(PapercutReport))(line).report]))
						.map((report) => `${report.summary}: expected ${report.expected}; happened ${report.happened}`)
				: [],
		written,
		libraryCommit: record.description?.agent?.knowledge?.libraryCommit ?? null,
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

	return {
		run: basename(runDir),
		players: ids.flatMap((id) => (existsSync(join(dirname(runDir), id, "run.json")) ? [readPlayer(join(dirname(runDir), id))] : [])),
		team: { score: team.score ?? null, chat: chat.slice(-TEAM_CHARS / 2), shared: textFiles(join(runDir, "shared"), TEAM_CHARS / 2) },
	};
};

/** `content` cut to `chars` characters, its start and its end kept (the end holds the agent's reflection after the run), the cut marked. */
export const cutMiddle = (content: string, chars: number): string => {
	if (content.length <= chars) return content;
	const head = Math.floor(chars / 4);
	const tail = chars - head;

	return `${content.slice(0, head)}\n[... ${content.length - chars} characters of the conversation cut ...]\n${content.slice(content.length - tail)}`;
};

/** Who wrote a library file: the refine step, from runs, or a person (a seed, which refine never changes). */
export type Source = "refine" | "hand-written";

/**
 * A file of the library: its path in the repository, its header (a one-line description, who wrote it, for a skill how to run it and what it prints, and the evidence: runs
 * and what happened there), and its body. Both kinds carry the same header: a learning as front matter, a skill as comment lines, so `cat` shows it first.
 */
export type Entry = {
	readonly path: string;
	readonly description: string;
	readonly source: Source;
	readonly run: string | null;
	readonly prints: string | null;
	readonly evidence: readonly Evidence[];
	readonly body: string;
};

const EVIDENCE_LINE = /^- (\S+): (.*)$/;

const SKILL_HEADER_END = "// (end of header)";

const oneLine = (text: string): string => text.replaceAll("\n", " ").trim();

const headerLines = (entry: Omit<Entry, "path" | "body">): string[] => [
	`description: ${oneLine(entry.description)}`,
	...(entry.run === null ? [] : [`run: ${oneLine(entry.run)}`]),
	...(entry.prints === null ? [] : [`prints: ${oneLine(entry.prints)}`]),
	`source: ${entry.source}`,
	"evidence:",
	...entry.evidence.map((each) => `- ${each.run}: ${oneLine(each.what)}`),
];

/** A library file's text: for a learning, front matter and the note; for a skill, the header as `//` lines, then the program. */
export const entryFile = (entry: Entry): string =>
	entry.path.endsWith(".md")
		? `---\n${headerLines(entry).join("\n")}\n---\n\n${entry.body.trim()}\n`
		: `${headerLines(entry)
				.map((line) => `// ${line}`)
				.join("\n")}\n${SKILL_HEADER_END}\n${entry.body.trim()}\n`;

/** A library file read back into its parts; a file without the header is all body, with no description, and counts as the refine step's. */
export const parseEntry = (path: string, content: string): Entry => {
	const skill = path.endsWith(".ts");
	const end = content.indexOf(`\n${SKILL_HEADER_END}\n`);
	const front = skill ? null : /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(content);

	const parts = skill
		? end === -1
			? null
			: {
					header: content
						.slice(0, end)
						.split("\n")
						.map((line) => line.replace(/^\/\/ ?/, "")),
					body: content.slice(end + SKILL_HEADER_END.length + 2),
				}
		: front === null
			? null
			: { header: (front[1] ?? "").split("\n"), body: front[2] ?? "" };

	if (parts === null) return { path, description: "", source: "refine", run: null, prints: null, evidence: [], body: content };
	const value = (key: string): string | null => parts.header.find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2) ?? null;

	return {
		path,
		description: value("description") ?? "",
		source: value("source") === "hand-written" ? "hand-written" : "refine",
		run: value("run"),
		prints: value("prints"),
		evidence: parts.header.flatMap((line) => {
			const match = EVIDENCE_LINE.exec(line);

			return match === null ? [] : [{ run: match[1] ?? "", what: match[2] ?? "" }];
		}),
		body: parts.body,
	};
};

/** The library's entries as its working tree has them. */
export const readLibrary = (repo: string): Entry[] =>
	[...filesBelow(join(repo, "learnings")).map((path) => `learnings/${path}`), ...filesBelow(join(repo, "skills")).map((path) => `skills/${path}`)].flatMap((path) =>
		LEARNING_PATH.test(path) || SKILL_PATH.test(path) ? [parseEntry(path, readFileSync(join(repo, path), "utf8"))] : [],
	);

/** The library's index, `README.md`, which a run's agent reads first: each file, what it is for, for a skill how to run it and what it prints, and who wrote it (runs, or a person). */
export const indexOf = (entries: readonly Entry[]): string => {
	const from = (entry: Entry): string => (entry.source === "hand-written" ? "hand-written" : `from ${[...new Set(entry.evidence.map((each) => each.run))].join(", ") || "no run"}`);
	const learning = (entry: Entry): string => `- \`${entry.path}\`: ${entry.description || "(no description)"} (${from(entry)})`;

	const skill = (entry: Entry): string =>
		`- \`${entry.path}\`: ${entry.description || "(no description)"} (${from(entry)})\n  - run: \`${entry.run ?? `bun run /library/${entry.path}`}\`\n  - prints: ${entry.prints ?? "(not stated)"}`;

	const learnings = entries.filter((entry) => entry.path.startsWith("learnings/"));
	const skills = entries.filter((entry) => entry.path.startsWith("skills/"));

	return [
		"# Library",
		"",
		"Notes and programs kept from earlier runs. After each run a separate review read what happened in it and kept what looked useful for any world; each file names the runs it came from, or says it was written by hand.",
		"Read a note with `cat /library/learnings/NAME.md`. Each program starts with a header saying what it does, how to run it and what it prints; run it as its header says, or copy it into `/work/code` to change it.",
		"",
		"## Learnings",
		"",
		...(learnings.length === 0 ? ["(none yet)"] : learnings.map(learning)),
		"",
		"## Skills",
		"",
		...(skills.length === 0 ? ["(none yet)"] : skills.map(skill)),
		"",
	].join("\n");
};

/**
 * What a library must never hold (ADR-0030, ADR-0050): server-side access and what only the server or the debug screen knows, and the position of anything in a world, which
 * would also make a bench world's replay a test of memory. Each pattern says why it refuses. `prose` patterns, numbers that read as coordinates, check a learning's text and every
 * edit's description and evidence, not a program's code, where three numbers in a row are as often a list of angles.
 */
export const FAIRNESS_LINT: ReadonlyArray<{ readonly pattern: RegExp; readonly why: string; readonly prose?: true }> = [
	{ pattern: /\brcon\b/i, why: "names RCON" },
	{ pattern: /(^|[\s`"'(])\/(tp|teleport|give|gamemode|setblock|fill|summon|effect|time|weather|kill|locate|seed|execute|spawnpoint|setworldspawn)\b/im, why: "names a server command" },
	{ pattern: /\bseeds?\b/i, why: "names a world seed" },
	{ pattern: /\bF3\b/, why: "names the debug screen" },
	{ pattern: /\btelemetry\b|\bserver[ -]log/i, why: "names server telemetry or logs" },
	{ pattern: /\bt\d+-w\d+\b/i, why: "names a bench world" },
	{ pattern: /-?\d{2,6}(\.\d+)?\s*[, ]\s*-?\d{1,3}(\.\d+)?\s*[, ]\s*-?\d{2,6}(\.\d+)?\b/, why: "has coordinates (three numbers in a row)", prose: true },
	{ pattern: /\b[xz]\s*[=:]\s*-?\d{2,}/i, why: "has a coordinate", prose: true },
];

/** Why `prose` and `code` (a program, if the edit is a skill) are refused by the fairness lint; empty when they pass. */
export const fairnessFindings = (prose: string, code = ""): string[] =>
	FAIRNESS_LINT.flatMap(({ pattern, why, prose: proseOnly }) => (pattern.test(prose) || (proseOnly !== true && pattern.test(code)) ? [why] : []));

/** The SDK the skills import, and the compiler and Bun types they are checked with, from this checkout (`sandbox/README.md`). */
const SDK_ENTRY = join(CHECKOUT, "mcsdk", "src", "index.ts");

const TSRS = join(CHECKOUT, "sandbox", "node_modules", ".bin", "tsrs");

const TYPE_ROOTS = join(CHECKOUT, "sandbox", "node_modules", "@types");

/** The type errors of a skill checked against the SDK as `/work/code/tsconfig.json` checks a run's programs; empty when it checks. */
export const skillTypeErrors = (source: string): string => {
	const dir = mkdtempSync(join(tmpdir(), "refine-skill-"));

	try {
		writeFileSync(join(dir, "skill.ts"), source);
		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					lib: ["ESNext"],
					target: "ESNext",
					module: "Preserve",
					moduleResolution: "bundler",
					moduleDetection: "force",
					allowImportingTsExtensions: true,
					noEmit: true,
					strict: true,
					skipLibCheck: true,
					typeRoots: [TYPE_ROOTS],
					types: ["bun"],
					paths: { mcsdk: [SDK_ENTRY] },
				},
				files: ["skill.ts"],
			}),
		);
		const ran = Bun.spawnSync([TSRS, "--noEmit", "-p", dir], { stdout: "pipe", stderr: "pipe" });

		return ran.exitCode === 0 ? "" : `${ran.stdout.toString()}${ran.stderr.toString()}`.trim().slice(0, 2000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

export type Verdict = { readonly edit: Edit; readonly refused: string | null };

/** How edits are judged: who proposes them (the refine step, or a person adding a seed), and how a skill is type-checked. */
export type JudgeOptions = { readonly source?: Source; readonly typeErrors?: (source: string) => string };

const oneLineOf = (text: string | undefined, most: number): boolean => text !== undefined && text.trim() !== "" && !text.includes("\n") && text.length <= most;

/**
 * Each edit with why it is refused, or null for accepted: its path names a learning or a skill, an add names a new file and an update or remove an existing one, at most one edit
 * per path and `MAX_EDITS` in all, the refine step never touches a hand-written file, a one-line description and for a skill a one-line `run` and `prints`, evidence naming at least
 * one of `runs` (a person's seed needs none), the size limits, the fairness lint, the library's size, and a skill type-checks.
 */
export const judge = (edits: readonly Edit[], library: readonly Entry[], runs: ReadonlySet<string>, options: JudgeOptions = {}): Verdict[] => {
	const present = new Map(library.map((entry) => [entry.path, entry]));
	const source = options.source ?? "refine";
	const typeErrors = options.typeErrors ?? skillTypeErrors;
	const seen = new Set<string>();
	let count = library.length;

	return edits.map((edit, index): Verdict => {
		const refuse = (why: string): Verdict => ({ edit, refused: why });
		const learning = LEARNING_PATH.test(edit.path);

		if (index >= MAX_EDITS) return refuse(`more than ${MAX_EDITS} edits`);

		if (!learning && !SKILL_PATH.test(edit.path)) return refuse("the path is not learnings/NAME.md or skills/NAME.ts (lower case, digits and dashes)");

		if (seen.has(edit.path)) return refuse("another edit of this run names the same path");
		seen.add(edit.path);

		if (edit.op === "add" && present.has(edit.path)) return refuse("adds a file the library has; update it instead");

		if (edit.op !== "add" && !present.has(edit.path)) return refuse(`${edit.op === "update" ? "updates" : "removes"} a file the library does not have`);

		if (source === "refine" && present.get(edit.path)?.source === "hand-written") return refuse("the file is hand-written; only a person changes it");

		if (source === "refine" && !edit.evidence.some((each) => runs.has(each.run) && each.what.trim() !== "")) return refuse(`no evidence from the runs read (${[...runs].join(", ")})`);

		if (edit.op === "remove") return { edit, refused: null };
		const content = edit.content ?? "";

		if (!oneLineOf(edit.description, 200)) return refuse("the description is not one line of at most 200 characters");

		if (!learning && (!oneLineOf(edit.run, 200) || !oneLineOf(edit.prints, 300))) return refuse("a skill needs one line saying how to run it (run) and one saying what it prints (prints)");
		const limits = learning ? LEARNING_LIMITS : SKILL_LIMITS;

		if (content.trim() === "" || content.split("\n").length > limits.lines || content.length > limits.chars)
			return refuse(`the content is empty or over ${limits.lines} lines or ${limits.chars} characters`);
		const told = [edit.description, edit.run, edit.prints, ...edit.evidence.map((each) => each.what)].join("\n");
		const findings = learning ? fairnessFindings(`${told}\n${content}`) : fairnessFindings(told, content);

		if (findings.length > 0) return refuse(`fairness lint: ${findings.join("; ")}`);

		if (edit.op === "add" && count >= MAX_ENTRIES) return refuse(`the library has ${MAX_ENTRIES} files`);

		if (!learning) {
			const errors = typeErrors(content);

			if (errors !== "") return refuse(`does not type-check against the SDK: ${errors}`);
		}

		if (edit.op === "add") count++;

		return { edit, refused: null };
	});
};

/** Applies the accepted edits to the working tree of `repo`, written by `source`: an update keeps the file's earlier evidence before the new. Answers the library as it is after them. */
export const applyEdits = (repo: string, verdicts: readonly Verdict[], source: Source = "refine"): Entry[] => {
	const before = new Map(readLibrary(repo).map((entry) => [entry.path, entry]));

	for (const { edit, refused } of verdicts) {
		if (refused !== null) continue;
		const file = join(repo, edit.path);

		if (edit.op === "remove") {
			rmSync(file);
			continue;
		}

		const earlier = edit.op === "update" ? (before.get(edit.path)?.evidence ?? []) : [];
		const skill = edit.path.endsWith(".ts");

		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			entryFile({
				path: edit.path,
				description: edit.description ?? "",
				source,
				run: skill ? (edit.run ?? null) : null,
				prints: skill ? (edit.prints ?? null) : null,
				evidence: [...earlier, ...edit.evidence].slice(-8),
				body: edit.content ?? "",
			}),
		);
	}

	const after = readLibrary(repo);

	writeFileSync(join(repo, "README.md"), indexOf(after));

	return after;
};

const SYSTEM = `You keep a library of notes and programs for AI agents that play Minecraft by writing TypeScript against an SDK, mcsdk, inside a sandbox. Each run's agent finds the library read-only at /library: learnings/NAME.md (short notes) and skills/NAME.ts (programs it can run with \`bun run /library/skills/NAME.ts\`), listed in /library/README.md. The agent sees the game only as a player does: the screen, read as text, and what its programs observe.

You get the records of runs that just ended: each player's conversation (its tool calls, their results, the events it got, and at the end its own account of the run), the problems it filed (papercuts), the notes and programs it wrote, the evaluator's score (a label for you; agents never see it), and for a team run the players' messages and shared folder. Propose at most ${MAX_EDITS} small edits to the library that would help the next run's agent, in whatever world it plays.

Rules:
- Each edit adds, updates or removes one file. Prefer few, high-value edits; propose none if the runs show nothing new. Update an existing file rather than add a near-duplicate; remove a file the runs show is wrong or harmful.
- A learning is a short note, at most 30 lines: what to do or avoid, when, and why, with the SDK calls involved. No story, no praise.
- Every edit carries evidence: the run id and what happened there (a death and its cause, a call that failed and the fix that worked, a milestone reached and how). Trust what the transcript shows (tool results, deaths, score) over what the agent says about itself: agents often blame the game or the SDK wrongly.
- Only general lessons: runs may be played on worlds that later runs replay, so never describe a particular world: no coordinates, directions to places, landmarks, or where resources were found.
- Nothing a fair player could not know: no coordinates from the server, no server commands (/give, /tp and the like), no RCON, world seeds or debug-screen data.
- A skill is a complete program in the style of the SDK README's examples (\`import { mcsdk } from "mcsdk";\`, take control, handle the Result errors, print what happened), taken from a program a run's agent wrote that worked, or a small fix of one; it must type-check against the SDK. Start it with a comment saying what it does and its command-line arguments.
- Do not write a file's header yourself: give its description, evidence and, for a skill, "run" (the command line, as \`bun run /library/skills/NAME.ts ARGS\`) and "prints" (what it prints or reports, one line) in the fields; "content" is the body (the note's text, or the program).
- Files marked "source: hand-written" were written by a person: do not edit or remove them.

Answer with one JSON object and nothing else:
{"edits":[{"op":"add|update|remove","path":"learnings/NAME.md or skills/NAME.ts (lower case, digits, dashes)","description":"one line: what the file is for","run":"skills only: how to run it","prints":"skills only: what it prints","content":"the whole body, for add and update","evidence":[{"run":"RUN_ID","what":"what happened there"}],"reason":"why this helps the next run"}]}`;

/** The request's evidence: the SDK's README, the library as it is, then each run's records, the conversations cut to share `CONVERSATION_CHARS`. */
export const requestText = (library: readonly Entry[], runs: readonly RunRecords[], sdkReadme: string): string => {
	const players = runs.flatMap((run) => run.players);
	const share = Math.floor(CONVERSATION_CHARS / Math.max(1, players.length));
	const files = (list: ReadonlyArray<{ path: string; text: string }>): string => list.map((file) => `--- ${file.path}\n${file.text}`).join("\n") || "(none)";

	const runText = (run: RunRecords): string =>
		[
			`# Run ${run.run}${run.team === null ? "" : ` (a team run of ${run.players.length} players)`}`,
			...(run.team === null
				? []
				: [
						`## Team score\n${JSON.stringify(run.team.score)}`,
						`## Game chat (chat.jsonl)\n${run.team.chat || "(none)"}`,
						`## Shared folder (/team, with each player's /team/home/NAME)\n${files(run.team.shared)}`,
					]),
			...run.players.map((player) =>
				[
					`## Player run ${player.run}`,
					`Task ${player.task}: ${player.objective}${player.template === null ? "" : ` (a bench world that later runs replay: keep lessons general)`}`,
					`Library at the start: ${player.libraryCommit ?? "none"}`,
					`Outcome (a label; the agent never saw it): ${JSON.stringify(player.outcome)}`,
					`### Papercuts\n${player.papercuts.join("\n") || "(none)"}`,
					`### What the agent wrote in /work\n${files(player.written)}`,
					`### Conversation\n${cutMiddle(player.conversation, share)}`,
				].join("\n\n"),
			),
		].join("\n\n");

	return [
		`# The SDK's README (what agents read at /work/docs/README.md)\n${sdkReadme}`,
		`# The library now\n${library.length === 0 ? "(empty)" : library.map((entry) => `--- ${entry.path}\n${entryFile(entry)}`).join("\n")}`,
		...runs.map(runText),
	].join("\n\n");
};

/** The proposal in a model's answer: the JSON object in it, which may sit in a code fence or after some words. */
export const proposalOf = (answer: string): Effect.Effect<readonly Edit[], RefineFailed> => {
	const start = answer.indexOf("{");
	const end = answer.lastIndexOf("}");

	return start === -1 || end < start
		? Effect.fail(failed(`the model's answer has no JSON object: ${answer.slice(0, 300)}`))
		: Schema.decodeUnknownEffect(Schema.fromJsonString(Proposal))(answer.slice(start, end + 1)).pipe(
				Effect.map((proposal) => proposal.edits),
				Effect.mapError((error) => failed(`the model's proposal is not edits: ${error.message}`)),
			);
};

const git = (repo: string, args: readonly string[]): Effect.Effect<string, RefineFailed> =>
	Effect.suspend(() => {
		const ran = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=lamo refine", "-c", "user.email=refine@lamo.invalid", ...args], { stdout: "pipe", stderr: "pipe" });

		return ran.exitCode === 0 ? Effect.succeed(ran.stdout.toString().trim()) : Effect.fail(failed(`git ${args.join(" ")} in ${repo}: ${ran.stderr.toString().trim()}`));
	});

/** Makes `repo` a library: a git repository with the index, the two folders and the refine log, in its first commit. Leaves a repository that has commits as it is. */
export const initLibrary = (repo: string): Effect.Effect<void, RefineFailed> =>
	Effect.gen(function* () {
		mkdirSync(repo, { recursive: true });

		if (!existsSync(join(repo, ".git"))) yield* git(repo, ["init", "-q", "-b", "main"]);

		if ((yield* git(repo, ["rev-list", "--all", "--count"])) !== "0") return;

		for (const dir of ["learnings", "skills", "refine"]) mkdirSync(join(repo, dir), { recursive: true });
		writeFileSync(join(repo, "learnings", ".gitkeep"), "");
		writeFileSync(join(repo, "skills", ".gitkeep"), "");
		writeFileSync(join(repo, LOG), "");
		writeFileSync(join(repo, "README.md"), indexOf([]));
		yield* git(repo, ["add", "-A"]);
		yield* git(repo, ["commit", "-q", "-m", "library: start (ADR-0050)"]);
	});

/** Holds the library's lock, a directory in its `.git`, while `effect` runs, so two refines never edit one library at once; waits for another's. */
const withLock = <A, E, R>(repo: string, effect: Effect.Effect<A, E, R>) => {
	const lock = join(repo, ".git", "refine.lock");

	const take = Effect.suspend(() => {
		try {
			mkdirSync(lock);

			return Effect.void;
		} catch {
			return Effect.fail(failed(`another refine holds ${lock}`));
		}
	});

	return Effect.acquireUseRelease(
		take.pipe(Effect.retry({ times: 450, schedule: Schedule.spaced(Duration.seconds(2)) })),
		() => effect,
		() => Effect.sync(() => rmSync(lock, { recursive: true, force: true })),
	);
};

/** What a refine did: its commit (null for a dry run), the runs it read, and the verdict on each edit the model proposed. */
export type Refined = { readonly commit: string | null; readonly runs: readonly string[]; readonly verdicts: readonly Verdict[] };

/**
 * Refines the library `repo` from the runs in `runDirs` (directories under `logs/runs`): asks the model, judges its edits, applies those accepted, and commits them with the index and a
 * refine log line, unless `dryRun`. The commit message names the runs. A run whose records are missing fails the refine before any request.
 */
export const refine = (repo: string, runDirs: readonly string[], options: { readonly dryRun?: boolean; readonly typeErrors?: (source: string) => string } = {}) =>
	withLock(
		repo,
		Effect.gen(function* () {
			const model = yield* RefineModel;
			const runs = yield* Effect.try({ try: () => runDirs.map((dir) => readRun(resolve(dir))), catch: (error) => failed(`cannot read the runs: ${String(error)}`) });
			const ids = new Set(runs.flatMap((run) => [run.run, ...run.players.map((player) => player.run)]));
			const library = readLibrary(repo);
			const parent = yield* git(repo, ["rev-parse", "HEAD"]);
			const answer = yield* model.ask(SYSTEM, requestText(library, runs, readFileSync(join(CHECKOUT, "mcsdk", "README.md"), "utf8")));
			const verdicts = judge(yield* proposalOf(answer), library, ids, { typeErrors: options.typeErrors });
			const accepted = verdicts.filter((verdict) => verdict.refused === null);
			const refused = verdicts.flatMap((verdict) => (verdict.refused === null ? [] : [{ path: verdict.edit.path, why: verdict.refused }]));
			const names = runs.map((run) => run.run);

			if (options.dryRun === true) return { commit: null, runs: names, verdicts } satisfies Refined;
			applyEdits(repo, verdicts);
			mkdirSync(join(repo, dirname(LOG)), { recursive: true });
			writeFileSync(
				join(repo, LOG),
				`${JSON.stringify({ at: new Date().toISOString(), runs: names, model: model.name, parent, edits: accepted.map(({ edit }) => ({ op: edit.op, path: edit.path, reason: edit.reason, evidence: edit.evidence })), refused })}\n`,
				{ flag: "a" },
			);
			yield* git(repo, ["add", "-A", "--", "README.md", "learnings", "skills", LOG]);
			yield* git(repo, ["commit", "-q", "-m", `refine: ${names.join(", ")} (${accepted.length} accepted, ${refused.length} refused)`]);

			return { commit: yield* git(repo, ["rev-parse", "HEAD"]), runs: names, verdicts } satisfies Refined;
		}),
	);

/**
 * Adds or replaces a hand-written file (a seed a person wrote) in the library `repo` and commits it: the same checks as the refine step's edits but evidence, the file marked
 * `source: hand-written`, which the index shows and the refine step never changes. `edit.op` is `add` for a new file and `update` for one the library has.
 */
export const addHandWritten = (repo: string, edit: Edit, typeErrors: (source: string) => string = skillTypeErrors) =>
	withLock(
		repo,
		Effect.gen(function* () {
			const [verdict] = judge([edit], readLibrary(repo), new Set(), { source: "hand-written", typeErrors });

			if (verdict === undefined || verdict.refused !== null) return yield* Effect.fail(failed(`${edit.path} refused: ${verdict?.refused ?? "no verdict"}`));
			applyEdits(repo, [verdict], "hand-written");
			yield* git(repo, ["add", "-A", "--", "README.md", "learnings", "skills"]);
			yield* git(repo, ["commit", "-q", "-m", `${edit.op} (hand-written): ${edit.path}`]);

			return yield* git(repo, ["rev-parse", "HEAD"]);
		}),
	);
