import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, type Message, messageText } from "../../../sandbox/src/records.ts";
import { mainEntries, orderToolResults, readPlay } from "./session.ts";

/** The failure tags a run's records can earn (`tagRun`). */
export type FailureTag = "api_misuse" | "doc_reread_loop" | "slow_turns" | "no_answer" | "blind_config" | "logic_or_spatial";

/** What a run's record says that the tags read. */
export type TaggedRun = {
	readonly objective: string;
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

/** The tags' thresholds: errors of a wrong shape, rereads of one doc file, doc reads, their share of calls, the p90 model latency and the model's share of play. */
const LIMITS = { apiErrors: 2, rereads: 3, docReads: 8, docShare: 0.3, slowP90Ms: 15_000, modelShare: 0.6, workingRuns: 3 };

const textOf = (message: Message): string => (message.role === "assistant" ? "" : messageText(message.content));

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

type TurnLine = { readonly kind?: string; readonly name?: string; readonly parent?: string | null; readonly attrs?: { readonly latencyMs?: number; readonly playedMs?: number } };

/** The latency of each main turn and the play time at the last, from the trace. */
const turnTimes = (agentDir: string) => {
	const path = join(agentDir, "control", "trace.jsonl");

	const turns = existsSync(path)
		? readFileSync(path, "utf8")
				.split("\n")
				.flatMap((line): TurnLine[] => {
					try {
						// SAFETY: a trace line is the broker's JSON object; only the fields read here are used, each checked where it is read.
						const parsed = line.length === 0 ? undefined : (JSON.parse(line) as TurnLine);

						return parsed?.kind === "turn" && parsed.name === "main" && parsed.parent === null ? [parsed] : [];
					} catch {
						return [];
					}
				})
		: [];

	return { latencies: turns.map((turn) => turn.attrs?.latencyMs ?? 0), playedMs: turns.at(-1)?.attrs?.playedMs ?? 0 };
};

/** What the tags were decided from, beside the tags. */
export type TagEvidence = {
	readonly apiErrors: number;
	readonly docReads: number;
	readonly calls: number;
	readonly maxRereads: number;
	readonly rereadsAfterCompaction: number;
	readonly compactions: number;
	readonly p90Ms: number;
	readonly modelShare: number;
	readonly programRuns: number;
};

export type Tagged = { readonly tags: FailureTag[]; readonly evidence: TagEvidence };

/** The failure tags of a run, from its record and its agent's records, with what they were decided from. A run that met its objective gets none but `slow_turns`. */
export const tagRun = (run: TaggedRun): Tagged => {
	const entries = mainEntries(run.agentDir);
	const compactionIds = entries.flatMap((entry) => (entry.kind === "pi.compaction" ? [Number(entry.id)] : []));
	const messages = orderToolResults(entries.filter((entry) => entry.kind !== "pi.compaction" && entry.kind !== "pi.system").flatMap((entry) => entry.model ?? []));
	const reads = entries.flatMap((entry) => (entry.model ?? []).flatMap((message) => (message.role === "assistant" ? docReads(message).map((files) => ({ files, id: Number(entry.id) })) : [])));
	const docCalls = reads.flatMap((read) => (read.files === null ? [] : [read]));

	const perFile = Map.groupBy(
		docCalls.flatMap((read) => (read.files ?? []).map((file) => ({ file, id: read.id }))),
		(read) => read.file,
	);

	const maxRereads = Math.max(0, ...[...perFile.values()].map((list) => list.length - 1));
	const rereadsAfterCompaction = [...perFile.values()].filter((list) => compactionIds.some((at) => list.some((read) => read.id < at) && list.some((read) => read.id > at))).length;
	const apiErrors = messages.filter((message) => message.role !== "assistant" && API_ERROR.test(textOf(message))).length;
	const { latencies, playedMs } = turnTimes(run.agentDir);
	const modelShare = playedMs === 0 ? 0 : latencies.reduce((sum, ms) => sum + ms, 0) / playedMs;
	const programRuns = readPlay(run.agentDir).actions.length > 0 ? cleanProgramRuns(run.agentDir) : 0;

	const evidence = {
		apiErrors,
		docReads: docCalls.length,
		calls: reads.length,
		maxRereads,
		rereadsAfterCompaction,
		compactions: compactionIds.length,
		p90Ms: quantile(latencies, 0.9),
		modelShare,
		programRuns,
	};

	const asks = run.said !== undefined || /\b(?:answer|say|tell)\b/i.test(run.objective);
	const blind = !run.frames && !["entities", "visibleSurfaces", "around", "heightGrid"].some((read) => run.reads.includes(read));
	const tags: FailureTag[] = [];

	if (evidence.p90Ms >= LIMITS.slowP90Ms || modelShare >= LIMITS.modelShare) tags.push("slow_turns");

	if (run.done) return { tags, evidence };

	if (apiErrors >= LIMITS.apiErrors) tags.push("api_misuse");

	if (maxRereads >= LIMITS.rereads || rereadsAfterCompaction > 0 || (docCalls.length >= LIMITS.docReads && docCalls.length >= LIMITS.docShare * reads.length)) tags.push("doc_reread_loop");

	if (asks && !(run.said ?? said(run.agentDir))) tags.push("no_answer");

	if (blind) tags.push("blind_config");

	if (!tags.some((tag) => tag === "api_misuse" || tag === "no_answer" || tag === "blind_config") && evidence.programRuns >= LIMITS.workingRuns) tags.push("logic_or_spatial");

	return { tags, evidence };
};

type BashLine = { readonly command?: string; readonly end?: { readonly status?: { readonly kind?: string; readonly code?: number } } | null };

/** The `bun run` commands that exited 0, from the bash records. */
const cleanProgramRuns = (agentDir: string): number => {
	const dir = join(agentDir, "records", "bash");

	return existsSync(dir)
		? readdirSync(dir).filter((file) => {
				// SAFETY: a bash record is the runtime's JSON object (`sandbox/src/bash.ts`); only the fields read here are used, each checked where it is read.
				const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as BashLine;

				return (record.command ?? "").includes("bun run") && record.end?.status?.kind === "exited" && record.end.status.code === 0;
			}).length
		: 0;
};

/** Whether the player said anything in the game's chat, by the trace's `say` actions. */
const said = (agentDir: string): boolean => {
	const path = join(agentDir, "control", "trace.jsonl");

	return existsSync(path) && readFileSync(path, "utf8").includes('"kind":"game-action","name":"say"');
};
