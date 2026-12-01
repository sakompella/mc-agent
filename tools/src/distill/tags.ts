import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, type Message, messageText } from "../../../sandbox/src/records.ts";
import { falseClaims, type ClaimMismatch } from "./claims.ts";
import { mainEntries, orderToolResults, readPlay } from "./session.ts";

/** The failure tags a run's records can earn (`tagRun`). `model_errors`: main turns whose model call failed (a refused request, an outage). */
export type FailureTag = "model_errors" | "api_misuse" | "doc_reread_loop" | "slow_turns" | "no_answer" | "blind_config" | "logic_or_spatial" | "false_claim";

/** What a run's record says that the tags read. */
export type TaggedRun = {
	readonly objective: string;
	readonly runDir?: string;
	readonly done: boolean;
	/** For a bench task that asks a question, whether the player said an answer; undefined for a task that asks none. */
	readonly said: boolean | undefined;
	/** Whether the run had frames, and the reads it had on, from its switches. */
	readonly frames: boolean;
	readonly reads: readonly string[];
	readonly agentDir: string;
};

/** Errors of code written against the SDK with a wrong shape: type errors from `tsc`, runtime type errors, and the SDK's refusals of a wrong argument. */
const API_ERROR = /\berror TS\d+|\bTypeError\b|\bReferenceError\b|is not a function|Cannot read propert(?:y|ies) of (?:undefined|null)|\bBadArgument\b/;

/** A bash command that only looks at the SDK's docs or source: a reader over /node_modules/mcsdk, /work/docs or docs/, and no program run. */
const DOC_PATH = /\/node_modules\/mcsdk|\/work\/docs|(?:^|\s)docs\//;

const READER = /^\s*(?:cd [^;&]+[;&]+\s*)?(?:cat|sed|grep|rg|head|tail|less|wc|ls|find|awk|nl)\b/;

const DOC_FILE = /(?:\/node_modules\/mcsdk|\/work\/docs|docs)\/[\w./-]+\.(?:ts|md)/g;

/** The tags' thresholds: errors of a wrong shape and their share of tool calls, rereads of one doc file, doc reads and their share of calls, the p90 model latency and the model's share of play. */
const LIMITS = { apiErrors: 3, apiShare: 0.1, rereads: 3, docReads: 8, docShare: 0.3, slowP90Ms: 15_000, failedTurns: 3, failedShare: 0.1, modelShare: 0.6, workingRuns: 3 };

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
const failedApiResult = (message: Extract<Message, { role: "toolResult" }>, program: boolean): boolean => {
	const text = messageText(message.content);
	const processFailed = message.isError || /(?:^|\n)exit code [1-9]\d*\b|ended: ran [\d.]+ s, exit code [1-9]\d*\b/.test(text);
	const sdkFailed = /"status"\s*:\s*"error"\s*,\s*"error"\s*:\s*\{\s*"kind"\s*:\s*"BadArgument"/.test(text);
	const stack = /\b(?:TypeError|ReferenceError):[^\n]*\n\s+at /.test(text);

	return (processFailed || (program && (sdkFailed || stack))) && API_ERROR.test(text);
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
				const program = call.name === "bash" && /\bbun\s+run\b/.test(looked(call.name, call));

				return result?.role === "toolResult" && failedApiResult(result, program);
			}).length
		);
	}, 0);

/** What the tags were decided from, beside the tags. */
export type TagEvidence = {
	readonly falseClaims: readonly ClaimMismatch[];
	readonly apiErrors: number;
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

	return {
		apiErrors: apiMisuse(messages),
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
	};
};

const rereadLoop = (evidence: TagEvidence): boolean =>
	evidence.maxRereads >= LIMITS.rereads || evidence.rereadsAfterCompaction > 0 || (evidence.docReads >= LIMITS.docReads && evidence.docReads >= LIMITS.docShare * evidence.calls);

const claimEvidence = (run: TaggedRun): readonly ClaimMismatch[] => (run.runDir === undefined ? [] : falseClaims(run.runDir, run.objective));

/** Record-backed failure tags; successful runs can still have model errors, slow turns or false claims. */
export const tagRun = (run: TaggedRun): Tagged => {
	const evidence = { ...evidenceOf(run.agentDir), falseClaims: claimEvidence(run) };
	const tags: FailureTag[] = [];

	if (evidence.failedTurns >= LIMITS.failedTurns && evidence.failedTurns >= LIMITS.failedShare * evidence.turns) tags.push("model_errors");

	if (evidence.p90Ms >= LIMITS.slowP90Ms || evidence.modelShare >= LIMITS.modelShare) tags.push("slow_turns");

	if (evidence.falseClaims.length > 0) tags.push("false_claim");

	if (run.done) return { tags, evidence };

	if (evidence.apiErrors >= LIMITS.apiErrors && evidence.apiErrors >= LIMITS.apiShare * evidence.calls) tags.push("api_misuse");

	if (rereadLoop(evidence)) tags.push("doc_reread_loop");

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
				// SAFETY: a bash record is the runtime's JSON object (`sandbox/src/bash.ts`); only the fields read here are used, each checked where it is read.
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
