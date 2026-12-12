import { createHash } from "node:crypto";
import type { Message } from "../../../sandbox/src/records.ts";
import { compactionFor, gameSummaryRequest } from "../../../sandbox/src/compaction.ts";
import { duration } from "../../../sandbox/src/main-loop/prompts.ts";
import { falseClaims } from "./claims.ts";
import { cutExamples, type Example, type TurnNote, type Withheld } from "./examples.ts";
import { assistantMessage, type CookbookMessage, historyMessage, opening, type ThinkingTarget } from "./protocol.ts";
import { replay, summaryMessage, type Window } from "./replay.ts";
import { type Run, type TailWhy, tailStart } from "./select.ts";
import { type Play, playedAt, readPlay, readTranscript, statedPlayedMs } from "./session.ts";
import { chatsOnly, claimTurns, idles } from "./targets.ts";
import type { Writer } from "./summary.ts";
import type { Tokens } from "./tokens.ts";

/** How the export cuts examples: Claude's thinking in the target or not, one example per turn or per segment between compactions, and the compaction points' jitter. */
export type ExportOptions = {
	readonly thinking: ThinkingTarget;
	readonly historyThinking?: boolean;
	readonly unit: "turn" | "segment";
	/** The most turns a summary lands after its compaction starts; 0 lands each at once. */
	readonly jitter: number;
	/** The input limit of the model the run is replayed for, which is also an example's most tokens. */
	readonly window: number;
	readonly keepFlagged: boolean;
	readonly requireCompletionCheck?: boolean;
	/** Train text-only turns that gave up while nothing ran, and turns that only chat, instead of leaving them untrained (`withheldTurns`). */
	readonly keepIdle?: boolean;
	/** Train turns whose chat claims the server telemetry contradicts (`falseClaims`), instead of leaving them untrained. */
	readonly keepFalseClaims?: boolean;
	/** Count a target's thinking as untrained, as `train.py` with `mask_thinking=True` weighs it, so trained tokens, task shares and empty turns count what trains. */
	readonly maskThinking?: boolean;
	/** Cut and count every turn without compaction or summaries: each turn's window is the run so far, and no summary is asked for. For an audit of the targets. */
	readonly dryRun?: boolean;
};

export type RunExport = {
	readonly kind: "exported";
	readonly examples: Example[];
	readonly notes: TurnNote[];
	readonly compactions: number;
	readonly summaries: { readonly input: number; readonly output: number; readonly cached: number };
	readonly tail: TailWhy | null;
	/** Whether the false-claim check could not judge the run's dig claims (`falseClaims`), which is not the same as finding none. */
	readonly claimsUnchecked: boolean;
};

/** A number in [0, 1) fixed by `text`. */
const seeded = (text: string): number => createHash("sha256").update(text).digest().readUInt32BE(0) / 2 ** 32;

/** A run the export takes nothing from, and why. */
export type RunSkipped = { readonly kind: "skipped"; readonly why: string };

/** The target turns of `messages` left untrained for what they do: a text-only turn that gave up while nothing of the agent's ran, or one that only chats. */
export const withheldTurns = (messages: readonly Message[], play: Play, objective: string): Map<number, "idle" | "chatter"> =>
	new Map(
		messages.flatMap((message, at): [number, "idle" | "chatter"][] => {
			if (idles(messages, play, at)) return [[at, "idle"]];

			return chatsOnly(message, objective) ? [[at, "chatter"]] : [];
		}),
	);

/** A dry run's windows: each assistant message's turn sees the whole run before it, uncompacted and uncounted. */
const wholeWindows = (messages: readonly Message[]): Window[] => messages.flatMap((message, at) => (message.role === "assistant" ? [{ at, compaction: null, start: 0, tokens: 0 }] : []));

/**
 * The run replayed as Inkling would have played it, compacting at the harness's thresholds for `options.window` with summaries `writer` writes from the game summary's
 * prompt, and cut into examples, the summary requests among them. A run with nothing to export is skipped, with why.
 */
export const exportRun = async (run: Run, options: ExportOptions, tokens: Tokens, writer: Writer): Promise<RunExport | RunSkipped> => {
	const play = readPlay(run.agentDir);
	const transcript = readTranscript(run.agentDir, play.postRun);

	if (transcript === undefined) return { kind: "skipped", why: "no main conversation" };

	if (transcript.tools.some((tool) => tool.name === "compact")) return { kind: "skipped", why: "it has the compact tool (shelley compaction)" };

	if (transcript.messages.some((message) => historyMessage(message) === undefined)) return { kind: "skipped", why: "main conversation contains images: teacher actions depend on unseen input" };
	const tail = tailStart(play, run.teamRun !== undefined);
	const tailAt = transcript.messages.findIndex((message) => message.role === "assistant" && tail !== undefined && message.timestamp >= tail.at);
	const messages = tailAt < 0 ? transcript.messages : transcript.messages.slice(0, tailAt);

	if (!messages.some((message) => message.role === "assistant")) return { kind: "skipped", why: `nothing before its ${tail?.why ?? "tail"}` };
	const open = opening(transcript.system, transcript.tools);
	const history = messages.map((message) => historyMessage(message, options.historyThinking));
	const targets = messages.map((message) => (message.role === "assistant" ? assistantMessage(message, options.thinking === "thinking") : []));
	const bare = options.maskThinking === true ? messages.map((message) => (message.role === "assistant" ? assistantMessage(message, false) : [])) : [];
	const { base, counts: all } = await tokens.messages([...open, ...history.flatMap((forms) => forms ?? []), ...targets.flat(), ...bare.flat()]);
	let next = 0;
	const take = (forms: readonly CookbookMessage[]): number => forms.reduce((total) => total + (all[next++] ?? 0), 0);
	const openingTokens = base + take(open);
	const counts = history.map((forms) => take(forms ?? []));
	const targetCounts = targets.map(take);
	const bareCounts = bare.map(take);
	const trained = options.maskThinking === true ? bareCounts : options.unit === "turn" ? targetCounts : counts;
	const spent = { input: 0, output: 0, cached: 0 };
	const summaries: { readonly message: CookbookMessage; readonly tokens: number }[] = [];
	const summaryExamples: Example[] = [];

	const replayed = async (): Promise<readonly Window[]> =>
		(
			await replay({
				messages,
				counts,
				openingTokens,
				window: options.window,
				policy: compactionFor(options.window),
				delay: (compaction) => Math.floor(seeded(`${run.id}/${compaction}`) * (options.jitter + 1)),
				summarize: async (summarized, at) => {
					const left = Math.max(0, run.capS * 1000 - Math.max(playedAt(play, messages[at]?.timestamp ?? 0), statedPlayedMs(messages, at)));
					const request = gameSummaryRequest(summarized, run.objective, duration(Math.ceil(left / 1000)) || "none");
					const summary = await writer(request);
					const head = historyMessage(summaryMessage(summary.text, 0)) ?? [];

					const written: CookbookMessage[] = [
						{ role: "system", content: request.system, trainable: false },
						{ role: "user", content: request.prompt, trainable: false },
						{ role: "assistant", content: summary.text, trainable: true },
					];

					const counted = await tokens.messages([...head, ...written]);
					const [headTokens = 0, ...writtenTokens] = counted.counts;
					const trained = writtenTokens[2] ?? 0;

					spent.input += summary.inputTokens;
					spent.output += summary.outputTokens;
					spent.cached += summary.cached ? 1 : 0;
					summaries.push(...head.map((message) => ({ message, tokens: headTokens })));
					summaryExamples.push({ messages: written, meta: { run: run.id, kind: "summary", turns: [at], tokens: counted.base + writtenTokens.reduce((total, count) => total + count, 0), trained } });

					return { text: summary.text, tokens: headTokens };
				},
			})
		).windows;

	const windows = options.dryRun === true ? wholeWindows(messages) : await replayed();
	const claims = options.keepFalseClaims === true ? [] : falseClaims(run);
	const claimed = [...claimTurns(messages, play, claims ?? [])].map((at): [number, Withheld] => [at, "false-claim"]);
	const withheld = new Map<number, Withheld>([...claimed, ...(options.keepIdle === true ? [] : withheldTurns(messages, play, run.objective))]);

	const { examples, notes } = cutExamples(
		{ run: run.id, messages, history, targets, counts, targetCounts, trained, open, windows, summaries, tail: tail?.at, withheld },
		options.unit,
		options.window,
		options.keepFlagged,
		options.requireCompletionCheck,
	);

	const fitting = summaryExamples.filter((example) => example.meta.tokens <= options.window && example.meta.trained > 0);

	return { kind: "exported", examples: [...fitting, ...examples], notes, compactions: summaries.length, summaries: spent, tail: tail?.why ?? null, claimsUnchecked: claims === undefined };
};
