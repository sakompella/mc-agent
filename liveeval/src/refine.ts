import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Context, Duration, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { type Entry, entryFile, indexOf, readLibrary, SKILL_PATH, type Source } from "./library-files.ts";
import { failed, RefineFailed } from "./refine-failed.ts";
import { Edit, judge, MAX_EDITS, type Verdict } from "./refine-judge.ts";
import { type Candidate, readRun, type RunRecords } from "./refine-records.ts";
import { CHECKOUT, simCheckReady, type SkillChecks, type SkillPlace, type SkillSdk, skillTypeErrors } from "./skill-checks.ts";

/**
 * The library's harvest and refine steps (ADR-0050). After every run, the files its agents left for later runs (`/work/skills` and `/work/notes`, and a team's `/team/tools`,
 * `/team/notes` and `/team/home`) are kept in the library as candidates, as they are, under `candidates/RUN/`, which runs never see. The refine step also has a model read what the run's players saw, did and wrote, the score as a label, and the library as it is, and proposes at most `MAX_EDITS` small edits (add or
 * update one learning or skill, or retire one that is wrong or overtaken, each with evidence). The library only grows: a retired file stays, marked with why. A script checks
 * each edit: its path and size, that its evidence names a run it was given, the fairness lint, and for a skill that it type-checks against the SDK. The accepted edits, the
 * regenerated index and a line of the refine log become one commit of the library's repository, whose message names the runs; rollback is `git revert`.
 */

/** How much of the players' conversations, in characters, one refine request carries in all; each player gets an equal share, cut in the middle. */
const CONVERSATION_CHARS = 600_000;

/** The refine log, in the library's repository but never given to a run. */
const LOG = "refine/history.jsonl";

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

/** `content` cut to `chars` characters, its start and its end kept (the end holds the agent's reflection after the run), the cut marked. */
export const cutMiddle = (content: string, chars: number): string => {
	if (content.length <= chars) return content;
	const head = Math.floor(chars / 4);
	const tail = chars - head;

	return `${content.slice(0, head)}\n[... ${content.length - chars} characters of the conversation cut ...]\n${content.slice(content.length - tail)}`;
};

/**
 * Applies the accepted edits to the working tree of `repo`, written by `source`: an update keeps the file's earlier evidence before the new; a retire keeps the file and marks it
 * with why and the runs that showed it. Nothing is deleted. Answers the library as it is after them.
 */
export const applyEdits = (repo: string, verdicts: readonly Verdict[], source: Source = "refine"): Entry[] => {
	const before = new Map(readLibrary(repo).map((entry) => [entry.path, entry]));

	for (const { edit, refused } of verdicts) {
		if (refused !== null) continue;
		const earlier = before.get(edit.path);
		const evidence = [...(earlier?.evidence ?? []), ...edit.evidence].slice(-8);
		const skill = edit.path.endsWith(".ts");
		const file = join(repo, edit.path);

		const entry: Entry =
			edit.op === "retire" && earlier !== undefined
				? { ...earlier, retired: `${edit.retired ?? ""} (${[...new Set(edit.evidence.map((each) => each.run))].join(", ")})`, evidence }
				: {
						path: edit.path,
						description: edit.description ?? "",
						source,
						run: skill ? (edit.run ?? null) : null,
						prints: skill ? (edit.prints ?? null) : null,
						retired: null,
						evidence,
						body: edit.content ?? "",
					};

		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, entryFile(entry));
	}

	const after = readLibrary(repo);

	writeFileSync(join(repo, "README.md"), indexOf(after));

	return after;
};

/** The folder of the library that keeps candidates, apart from what runs get. */
const CANDIDATES = "candidates";

/** Where the library keeps `candidate`: `candidates/RUN/` and its place in the run, as `skills/NAME.ts`, `notes/NAME.md` or `team/tools/NAME.ts`. */
export const candidatePath = (candidate: Candidate): string => join(CANDIDATES, candidate.run, candidate.from.replace(/^\/(work\/)?/, ""));

/** A kept candidate: its path in the library, where it was in the run, the run, and for a program its type errors ("" for none; null for a note). */
export type Kept = { readonly path: string; readonly from: string; readonly run: string; readonly typeErrors: string | null };

/** Every file the runs' agents left for later runs, the players' and the team's. */
const candidatesOf = (runs: readonly RunRecords[]): Candidate[] => runs.flatMap((run) => [...run.players.flatMap((player) => player.left), ...(run.team?.left ?? [])]);

/** Where `candidate` is type-checked: at its place in its run, beside the other files its run left, which it may import. */
const placeOf = (candidate: Candidate, candidates: readonly Candidate[]): SkillPlace => ({
	path: candidate.from.slice(1),
	beside: candidates.flatMap((other) => (other.run === candidate.run && other !== candidate ? [{ path: other.from.slice(1), text: other.text }] : [])),
});

/** Writes `candidates` into `repo` as they are, at `candidatePath`, and type-checks each program against its run's SDK beside the rest of its run's; nothing is deleted. */
const keepCandidates = (repo: string, candidates: readonly Candidate[], typeErrors: (source: string, sdk: SkillSdk | null, place: SkillPlace) => string): Kept[] =>
	candidates.map((candidate) => {
		const path = candidatePath(candidate);

		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), candidate.text);
		const typeChecked = candidate.from.endsWith(".ts") ? typeErrors(candidate.text, candidate.sdk, placeOf(candidate, candidates)).slice(0, 2000) : null;

		return { path, from: candidate.from, run: candidate.run, typeErrors: typeChecked };
	});

const SYSTEM = `You keep a library of notes and programs for AI agents that play Minecraft by writing TypeScript against an SDK, mcsdk, inside a sandbox. Each run's agent finds the library read-only at /library: learnings/NAME.md (short notes) and skills/NAME.ts (programs it can run with \`bun run /library/skills/NAME.ts\`), listed in /library/README.md. The agent sees the game only as a player does: the screen, read as text, and what its programs observe.

You get the records of runs that just ended: each player's conversation (its tool calls, their results, the events it got, and at the end its own account of the run), the problems it filed (papercuts), the notes and programs it wrote, the evaluator's score (a label for you; agents never see it), and for a team run the game chat and the shared folder. The programs and notes the agents left for later runs (/work/skills and /work/notes, and a team's /team/tools, /team/notes and /team/home) are kept as candidates, which runs do not get; an edit may bring one into learnings/ or skills/, fixed or cut down where needed, with its run as evidence. Propose at most ${MAX_EDITS} small edits to the library that would help the next run's agent, in whatever world it plays.

Rules:
- Each edit adds or updates one file, or retires one. The library only grows: nothing is deleted. Retire a file the runs show is wrong or overtaken, with "retired": "superseded by PATH" or "wrong: REASON"; it stays, marked, after the current files. Prefer few, high-value edits; propose none if the runs show nothing new. Update an existing file rather than add a near-duplicate.
- A learning is a short note, at most 30 lines: what to do or avoid, when, and why, with the SDK calls involved. No story, no praise.
- Every edit carries evidence: the run id and what happened there (a death and its cause, a call that failed and the fix that worked, a milestone reached and how). Trust what the transcript shows (tool results, deaths, score) over what the agent says about itself: agents often blame the game or the SDK wrongly.
- Only general lessons: runs may be played on worlds that later runs replay, so never describe a particular world: no coordinates, directions to places, landmarks, or where resources were found.
- Nothing a fair player could not know: no coordinates from the server, no server commands (/give, /tp and the like), no RCON, world seeds or debug-screen data.
- A skill is a complete program in the style of the SDK README's examples (\`import { mcsdk } from "mcsdk";\`, take control, handle the Result errors, print what happened), taken from a program a run's agent wrote that worked, or a small fix of one; it must type-check against the SDK. Start it with a comment saying what it does and its command-line arguments.
- Do not write a file's header yourself: give its description, evidence and, for a skill, "run" (the command line, as \`bun run /library/skills/NAME.ts ARGS\`) and "prints" (what it prints or reports, one line) in the fields; "content" is the body (the note's text, or the program).
- Files marked "source: hand-written" were written by a person: do not update or retire them.

Answer with one JSON object and nothing else:
{"edits":[{"op":"add|update|retire","path":"learnings/NAME.md or skills/NAME.ts (lower case, digits, dashes)","description":"one line: what the file is for","run":"skills only: how to run it","prints":"skills only: what it prints","content":"the whole body, for add and update","retired":"retire only: superseded by PATH, or wrong: REASON","evidence":[{"run":"RUN_ID","what":"what happened there"}],"reason":"why this helps the next run"}]}`;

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

/** What a harvest did: its commit (null when the runs left nothing), the runs it read, and the candidates it kept. */
export type Harvested = { readonly commit: string | null; readonly runs: readonly string[]; readonly kept: readonly Kept[] };

/** What a refine did: its commit (null for a dry run), the runs it read, the candidates it kept, and the verdict on each edit the model proposed. */
export type Refined = { readonly commit: string | null; readonly runs: readonly string[]; readonly kept: readonly Kept[]; readonly verdicts: readonly Verdict[] };

const readRuns = (runDirs: readonly string[]) => Effect.try({ try: () => runDirs.map((dir) => readRun(resolve(dir))), catch: (error) => failed(`cannot read the runs: ${String(error)}`) });

const typeCheck =
	(typeErrors: ((source: string) => string) | undefined) =>
	(source: string, sdk: SkillSdk | null, place: SkillPlace): string =>
		typeErrors === undefined ? skillTypeErrors(source, sdk ?? undefined, place) : typeErrors(source);

/** A line of the refine log: a harvest's runs and candidates, or a refine's with its model, the commit it started from, and its edits landed and refused. */
type LogLine =
	| { readonly harvest: readonly string[]; readonly kept: readonly Kept[] }
	| {
			readonly runs: readonly string[];
			readonly model: string;
			readonly parent: string;
			readonly kept: readonly Kept[];
			readonly edits: ReadonlyArray<Pick<Edit, "op" | "path" | "reason" | "evidence">>;
			readonly refused: ReadonlyArray<{ readonly path: string; readonly why: string }>;
	  };

const appendLog = (repo: string, line: LogLine): void => {
	mkdirSync(join(repo, dirname(LOG)), { recursive: true });
	writeFileSync(join(repo, LOG), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`, { flag: "a" });
};

/**
 * Keeps what the agents of the runs in `runDirs` (directories under `logs/runs`) left for later runs in the library `repo` as candidates (`keepCandidates`), with a line of the
 * refine log, in one commit whose message names the runs; no model is asked, and nothing runs get changes. Runs that left nothing make no commit.
 */
export const harvest = (repo: string, runDirs: readonly string[], options: { readonly typeErrors?: (source: string) => string } = {}) =>
	withLock(
		repo,
		Effect.gen(function* () {
			const runs = yield* readRuns(runDirs);
			const names = runs.map((run) => run.run);
			const kept = keepCandidates(repo, candidatesOf(runs), typeCheck(options.typeErrors));

			if (kept.length === 0) return { commit: null, runs: names, kept } satisfies Harvested;
			appendLog(repo, { harvest: names, kept });
			yield* git(repo, ["add", "-A", "--", CANDIDATES, LOG]);
			yield* git(repo, ["commit", "-q", "-m", `harvest: ${names.join(", ")} (${kept.length} candidates)`]);

			return { commit: yield* git(repo, ["rev-parse", "HEAD"]), runs: names, kept } satisfies Harvested;
		}),
	);

/**
 * Refines the library `repo` from the runs in `runDirs` (directories under `logs/runs`): keeps what their agents left as candidates, as `harvest` does, then asks the model with
 * the library as it is, judges its edits, applies those accepted, and commits all of it with the index and a refine log line, unless `dryRun`, which changes nothing. The commit
 * message names the runs. A run whose records are missing fails the refine before any request.
 */
export const refine = (repo: string, runDirs: readonly string[], options: SkillChecks & { readonly dryRun?: boolean } = {}) =>
	withLock(
		repo,
		Effect.gen(function* () {
			const model = yield* RefineModel;
			const runs = yield* readRuns(runDirs);
			const ids = new Set(runs.flatMap((run) => [run.run, ...run.players.map((player) => player.run)]));
			const library = readLibrary(repo);
			const parent = yield* git(repo, ["rev-parse", "HEAD"]);

			if (options.simFailures === undefined) yield* simCheckReady;
			const answer = yield* model.ask(SYSTEM, requestText(library, runs, readFileSync(join(CHECKOUT, "mcsdk", "README.md"), "utf8")));
			const verdicts = judge(yield* proposalOf(answer), library, ids, options);
			const names = runs.map((run) => run.run);

			if (options.dryRun === true) return { commit: null, runs: names, kept: [], verdicts } satisfies Refined;
			const kept = keepCandidates(repo, candidatesOf(runs), typeCheck(options.typeErrors));

			applyEdits(repo, verdicts);
			const landed = verdicts.filter((verdict) => verdict.refused === null);
			const refused = verdicts.flatMap((verdict) => (verdict.refused === null ? [] : [{ path: verdict.edit.path, why: verdict.refused }]));

			appendLog(repo, { runs: names, model: model.name, parent, kept, edits: landed.map(({ edit }) => ({ op: edit.op, path: edit.path, reason: edit.reason, evidence: edit.evidence })), refused });
			yield* git(repo, ["add", "-A", "--", "README.md", "learnings", "skills", LOG, ...(kept.length === 0 ? [] : [CANDIDATES])]);
			yield* git(repo, ["commit", "-q", "-m", `refine: ${names.join(", ")} (${landed.length} accepted, ${refused.length} refused${kept.length === 0 ? "" : `, ${kept.length} candidates kept`})`]);

			return { commit: yield* git(repo, ["rev-parse", "HEAD"]), runs: names, kept, verdicts } satisfies Refined;
		}),
	);

/**
 * Adds or replaces a hand-written file (a seed a person wrote) in the library `repo` and commits it: the same checks as the refine step's edits but evidence, the file marked
 * `source: hand-written`, which the index shows and the refine step never changes. `edit.op` is `add` for a new file and `update` for one the library has.
 */
export const addHandWritten = (repo: string, edit: Edit, checks: SkillChecks = {}) =>
	withLock(
		repo,
		Effect.gen(function* () {
			if (checks.simFailures === undefined && SKILL_PATH.test(edit.path)) yield* simCheckReady;
			const [verdict] = judge([edit], readLibrary(repo), new Set(), { ...checks, source: "hand-written" });

			if (verdict === undefined || verdict.refused !== null) return yield* Effect.fail(failed(`${edit.path} refused: ${verdict?.refused ?? "no verdict"}`));
			applyEdits(repo, [verdict], "hand-written");
			yield* git(repo, ["add", "-A", "--", "README.md", "learnings", "skills"]);
			yield* git(repo, ["commit", "-q", "-m", `${edit.op} (hand-written): ${edit.path}`]);

			return yield* git(repo, ["rev-parse", "HEAD"]);
		}),
	);
