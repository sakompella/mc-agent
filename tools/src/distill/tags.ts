import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, type Message, messageText } from "../../../sandbox/src/records.ts";
import { falseClaims, type ClaimMismatch } from "./claims.ts";
import { answersNudge } from "./nudge.ts";
import { type Span, busySpans, duringPlay, mainEntries, orderToolResults, readPlay, readTrace, spanEnd, startOf } from "./session.ts";

/**
 * The failure tags a run's records can earn (`tagRun`). `model_errors`: main turns whose model call failed (a refused request, an outage). `early_quit`: a run not done
 * whose player stopped playing with time left, by a long idle tail or by text-only replies to the harness's stop nudges.
 */
export type FailureTag = "model_errors" | "api_misuse" | "doc_reread_loop" | "slow_turns" | "no_answer" | "blind_config" | "logic_or_spatial" | "false_claim" | "early_quit";

/** What a run's record says that the tags read. */
export type TaggedRun = {
	readonly objective: string;
	/** The directory with the run's server telemetry (`serverDirOf`). */
	readonly serverDir?: string;
	/** The player the agent played, whose chat the false-claim check judges; every player's when a record alone names none. */
	readonly player?: string | undefined;
	readonly teamRun?: string | undefined;
	readonly done: boolean;
	/** For a bench task that asks a question, whether the player said an answer; undefined for a task that asks none. */
	readonly said: boolean | undefined;
	/** Whether the run had frames, and the reads it had on, from its switches. */
	readonly frames: boolean;
	readonly reads: readonly string[];
	readonly agentDir: string;
	/** The task's time limit, in seconds: a short task's idle tail limit is a third of it. */
	readonly capS: number;
};

/** Errors of code written against the SDK with a wrong shape: type errors from `tsc`, runtime type errors, and the SDK's refusals of a wrong argument. */
const API_ERROR = /\berror TS\d+|\bTypeError\b|\bReferenceError\b|is not a function|Cannot read propert(?:y|ies) of (?:undefined|null)|\bBadArgument\b/;

/** A bash command that only looks at the SDK's docs or source: a reader over /node_modules/mcsdk, /work/docs or docs/, and no program run. */
const DOC_PATH = /\/node_modules\/mcsdk|\/work\/docs|(?:^|\s)docs\//;

const READER = /^\s*(?:cd [^;&]+[;&]+\s*)?(?:cat|sed|grep|rg|head|tail|less|wc|ls|find|awk|nl)\b/;

const DOC_FILE = /(?:\/node_modules\/mcsdk|\/work\/docs|docs)\/[\w./-]+\.(?:ts|md)/g;

/**
 * The tags' thresholds: errors of a wrong shape and their share of tool calls, rereads of one doc file, doc reads and their share of calls, the p90 model latency and the
 * model's share of play, the idle tail at the end of play (`tagRun` takes another) and text-only replies to stop nudges.
 */
export const LIMITS = {
	apiErrors: 3,
	apiShare: 0.1,
	rereads: 3,
	docReads: 8,
	docShare: 0.3,
	slowP90Ms: 15_000,
	failedTurns: 3,
	failedShare: 0.1,
	modelShare: 0.6,
	workingRuns: 3,
	idleTailMs: 60_000,
	stopReplies: 3,
};

/** What a call names that may be a doc: a bash command, or the path the read tool reads; nothing for another tool. */
const looked = (name: string, args: AssistantMessage["content"][number] & { type: "toolCall" }): string => {
	if (name === "bash") return String(args.arguments["command"] ?? "");

	if (name === "read") return String(args.arguments["path"] ?? "");

	return "";
};

/** The doc files each tool call of `message` only reads, or null for a call that does more. */
const docReads = (message: AssistantMessage): (readonly string[] | null)[] =>
	message.content.flatMap((part) => {
		if (part.type !== "toolCall") return [];
		const command = looked(part.name, part);

		if (!DOC_PATH.test(command) || (part.name === "bash" && (!READER.test(command) || command.includes("bun run")))) return [null];

		return [command.match(DOC_FILE) ?? [command]];
	});

const quantile = (values: readonly number[], q: number): number => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0;

/** Failed, non-documentation results, including program failures masked by a shell pipeline. */
const failedApiResult = (message: Extract<Message, { role: "toolResult" }>): boolean => {
	const text = messageText(message.content);
	const processFailed = message.isError || /(?:^|\n)exit code [1-9]\d*\b/.test(text);
	const sdkFailed = /"status"\s*:\s*"error"\s*,\s*"error"\s*:\s*\{\s*"kind"\s*:\s*"BadArgument"/.test(text);
	const stack = /\b(?:TypeError|ReferenceError):[^\n]*\n\s+at /.test(text);

	return (processFailed || sdkFailed || stack || /\berror TS\d+\b/.test(text)) && API_ERROR.test(text);
};

export const apiMisuse = (messages: readonly Message[]): number =>
	messages.reduce((total, message, at) => {
		if (message.role !== "assistant") return total;
		const calls = message.content.filter((part) => part.type === "toolCall");
		const reads = docReads(message);
		const next = messages.slice(at + 1).findIndex((later) => later.role === "assistant");
		const results = messages.slice(at + 1, next < 0 ? undefined : at + 1 + next);

		return (
			total +
			calls.filter((call, index) => {
				if (reads[index] !== null) return false;
				const result = results.find((candidate) => candidate.role === "toolResult" && candidate.toolCallId === call.id);

				return result?.role === "toolResult" && failedApiResult(result);
			}).length
		);
	}, 0);

/** What the tags were decided from, beside the tags. */
export type TagEvidence = {
	/** Null when the check could not judge the run (`falseClaims`). */
	readonly falseClaims: readonly ClaimMismatch[] | null;
	readonly apiErrors: number;
	readonly apiErrorRate: number;
	readonly said: boolean;
	readonly docReads: number;
	readonly calls: number;
	readonly maxRereads: number;
	readonly rereadsAfterCompaction: number;
	readonly compactions: number;
	readonly turns: number;
	readonly failedTurns: number;
	readonly p90Ms: number;
	readonly modelShare: number;
	readonly programRuns: number;
	/** The time from the player's last action, or the end of the last program or heartbeat it was waiting on, to the end of play. */
	readonly idleTailMs: number;
	/** Text-only replies to the harness's stop nudges during play. */
	readonly stopReplies: number;
};

export type Tagged = { readonly tags: FailureTag[]; readonly evidence: TagEvidence };

/** What a run's records say about the tags. */
const evidenceOf = (agentDir: string): Omit<TagEvidence, "falseClaims"> => {
	const entries = mainEntries(agentDir);
	const compactionIds = entries.flatMap((entry) => (entry.kind === "pi.compaction" ? [Number(entry.id)] : []));
	const messages = orderToolResults(entries.filter((entry) => entry.kind !== "pi.compaction" && entry.kind !== "pi.system").flatMap((entry) => entry.model ?? []));
	const reads = entries.flatMap((entry) => (entry.model ?? []).flatMap((message) => (message.role === "assistant" ? docReads(message).map((files) => ({ files, id: Number(entry.id) })) : [])));
	const docCalls = reads.flatMap((read) => (read.files === null ? [] : [read]));

	const perFile = [
		...Map.groupBy(
			docCalls.flatMap((read) => (read.files ?? []).map((file) => ({ file, id: read.id }))),
			(read) => read.file,
		).values(),
	];

	const play = readPlay(agentDir);
	const latencies = play.turns.map((turn) => turn.latencyMs ?? 0);
	const failed = play.turns.filter((turn) => turn.failed).length;
	const playedMs = play.turns.at(-1)?.playedMs ?? 0;
	const apiErrors = apiMisuse(messages);

	return {
		apiErrors,
		apiErrorRate: apiErrors / Math.max(1, reads.length),
		said: play.said ?? false,
		docReads: docCalls.length,
		calls: reads.length,
		maxRereads: Math.max(0, ...perFile.map((list) => list.length - 1)),
		rereadsAfterCompaction: perFile.filter((list) => compactionIds.some((at) => list.some((read) => read.id < at) && list.some((read) => read.id > at))).length,
		compactions: compactionIds.length,
		turns: latencies.length,
		failedTurns: failed,
		p90Ms: quantile(latencies, 0.9),
		modelShare: playedMs === 0 ? 0 : latencies.reduce((sum, ms) => sum + ms, 0) / playedMs,
		programRuns: play.actions.length > 0 ? cleanProgramRuns(agentDir) : 0,
		idleTailMs: idleTail(agentDir),
		stopReplies: stopReplies(messages, play.postRun),
	};
};

const rereadLoop = (evidence: TagEvidence): boolean =>
	evidence.maxRereads >= LIMITS.rereads || evidence.rereadsAfterCompaction > 0 || (evidence.docReads >= LIMITS.docReads && evidence.docReads >= LIMITS.docShare * evidence.calls);

const quitEarly = (evidence: TagEvidence, idleTailMs: number): boolean => evidence.idleTailMs >= idleTailMs || evidence.stopReplies >= LIMITS.stopReplies;

const claimEvidence = (run: TaggedRun): readonly ClaimMismatch[] | null =>
	run.serverDir === undefined ? [] : (falseClaims({ serverDir: run.serverDir, objective: run.objective, player: run.player, teamRun: run.teamRun }) ?? null);

const claimed = (evidence: TagEvidence): boolean => (evidence.falseClaims?.length ?? 0) > 0;

/**
 * Record-backed failure tags, an idle tail of `idleTailMs` or more, or of a third of the task's cap when that is less, counting as quitting early; successful
 * runs can still have model errors, slow turns or false claims.
 */
export const tagRun = (run: TaggedRun, idleTailMs: number = LIMITS.idleTailMs): Tagged => {
	const evidence = { ...evidenceOf(run.agentDir), falseClaims: claimEvidence(run) };
	const tags: FailureTag[] = [];

	if (evidence.failedTurns >= LIMITS.failedTurns && evidence.failedTurns >= LIMITS.failedShare * evidence.turns) tags.push("model_errors");

	if (evidence.p90Ms >= LIMITS.slowP90Ms || evidence.modelShare >= LIMITS.modelShare) tags.push("slow_turns");

	if (claimed(evidence)) tags.push("false_claim");

	if (run.done) return { tags, evidence };

	if (evidence.apiErrors >= LIMITS.apiErrors && evidence.apiErrors >= LIMITS.apiShare * evidence.calls) tags.push("api_misuse");

	if (rereadLoop(evidence)) tags.push("doc_reread_loop");

	if (quitEarly(evidence, Math.min(idleTailMs, (run.capS * 1000) / 3))) tags.push("early_quit");

	if ((run.said !== undefined || /\b(?:answer|say|tell)\b/i.test(run.objective)) && !(run.said ?? evidence.said)) tags.push("no_answer");

	if (!run.frames && !["entities", "visibleSurfaces", "around", "heightGrid"].some((read) => run.reads.includes(read))) tags.push("blind_config");

	if (!tags.some((tag) => tag === "model_errors" || tag === "api_misuse" || tag === "no_answer" || tag === "blind_config") && evidence.programRuns >= LIMITS.workingRuns) tags.push("logic_or_spatial");

	return { tags, evidence };
};

type BashLine = { readonly command?: string; readonly end?: { readonly status?: { readonly kind?: string; readonly code?: number } } | null };

/** The `bun run` commands that exited 0, from the bash records. */
const cleanProgramRuns = (agentDir: string): number => {
	const dir = join(agentDir, "records", "bash");

	return existsSync(dir)
		? readdirSync(dir).filter((file) => {
				let record: BashLine;

				try {
					// SAFETY: runtime-owned bash record; only the checked fields below are read.
					record = JSON.parse(readFileSync(join(dir, file), "utf8")) as BashLine;
				} catch {
					return false;
				}

				return (record.command ?? "").includes("bun run") && record.end?.status?.kind === "exited" && record.end.status.code === 0;
			}).length
		: 0;
};

/** Replies with no tool call that answer a stop nudge, before the post-run turn (`duringPlay`; `postRunAt` is when the trace says the phase started). */
export const stopReplies = (messages: readonly Message[], postRunAt?: number): number => {
	const played = duringPlay(messages, postRunAt);

	return played.filter((_, at) => answersNudge(played, at)).length;
};

/**
 * The idle tail of a run from its trace: from the last moment the player acted or waited on something of its own (a game action, a bash command, a program it ran,
 * a heartbeat it set: `busySpans`, the stops the harness nudges at) to the end of play (the post-run phase, else the last main turn). A span the trace never closed
 * lasts to the end. Waiting on a running program or a pending heartbeat is not idle. 0 for a run without turns.
 */
export const idleTail = (agentDir: string): number => {
	const lines = readTrace(agentDir);
	const turns = lines.filter((line) => line.kind === "turn" && line.name === "main" && line.parent === null);
	const postRun = lines.find((line) => line.kind === "phase" && line.name === "post-run");
	const end = postRun === undefined ? Math.max(...turns.map((turn) => Date.parse(turn.end ?? turn.start ?? ""))) : startOf(postRun);
	const first = turns[0];

	if (first === undefined || !Number.isFinite(end)) return 0;
	const actions = lines.flatMap((line): Span[] => (line.kind === "game-action" ? [[startOf(line), spanEnd(line)]] : []));
	const active = [...actions, ...busySpans(lines)].flatMap(([start, stop]) => (start < end ? [Math.min(stop, end)] : []));

	return Math.max(0, end - Math.max(startOf(first), ...active.filter(Number.isFinite)));
};
