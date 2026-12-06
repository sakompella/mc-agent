import { createHash } from "node:crypto";
import type { Message } from "../../../sandbox/src/records.ts";
import { missingContext, windowText } from "./flags.ts";
import { historyMessage, type CookbookMessage } from "./protocol.ts";
import type { Window } from "./replay.ts";
import { recovers } from "./select.ts";
import { isTextOnly } from "./nudge.ts";
import { thinkingChars } from "./targets.ts";

/** Why a target turn is left untrained for what it does (`withheldTurns`). */
export type Withheld = "idle" | "chatter" | "false-claim";

export type Example = {
	readonly messages: CookbookMessage[];
	readonly meta: { readonly run: string; readonly kind: "turn" | "segment" | "summary"; readonly turns: readonly number[]; readonly tokens: number; readonly trained: number };
};

/**
 * A target turn and what became of it: an example's (`kept`), dropped for naming what its window lacks (`flagged`), for a completion claim nothing checked
 * (`unchecked`), for giving up in text while nothing of the agent's ran (`idle`), for only chatting (`chatter`), for saying in chat what the telemetry contradicts
 * (`false-claim`) or for having no token that would train (`empty`), after the run's useful part (`tail`), or too big (`unfit`). All but tail and unfit turns stay
 * in a segment's history, untrained. `textOnly` says it called no tool, `thinking` how many characters its thinking has.
 */
export type TurnNote = {
	readonly run: string;
	readonly at: number;
	readonly fate: "kept" | "flagged" | "tail" | "unfit" | "unchecked" | "idle" | "chatter" | "false-claim" | "empty";
	readonly textOnly: boolean;
	readonly thinking: number;
	readonly recovery: boolean;
	readonly missing: readonly string[];
	/** For a turn that names something its window lacks: its target, and the summary and newest messages its window held, cut short. */
	readonly sample?: { readonly target: string; readonly summary: string | null; readonly recent: string };
};

/** A replayed run, as `cutExamples` cuts it. */
export type Replayed = {
	readonly run: string;
	readonly messages: readonly Message[];
	/** Each message's form in Inkling's history, undefined for one it cannot be sent, and each assistant message's form as a target. */
	readonly history: readonly (readonly CookbookMessage[] | undefined)[];
	readonly targets: readonly (readonly CookbookMessage[])[];
	readonly counts: readonly number[];
	readonly targetCounts: readonly number[];
	/** Each message's tokens that train when it is a target: its target's, or its history form's in a segment, without its thinking when thinking is masked. */
	readonly trained: readonly number[];
	readonly open: readonly CookbookMessage[];
	readonly windows: readonly Window[];
	/** Each compaction's summary as the user message that heads the context after it, with its tokens. */
	readonly summaries: readonly { readonly message: CookbookMessage; readonly tokens: number }[];
	/** When the run's useful part ends (`tailStart`), in ms since the epoch. */
	readonly tail: number | undefined;
	/** Target turns left untrained for what they do (`withheldTurns`): giving up in text while nothing ran, only chatting, or a claim the telemetry contradicts. */
	readonly withheld?: ReadonlyMap<number, Withheld> | undefined;
};

const SAMPLE_CHARS = 1500;

const marked = (messages: readonly CookbookMessage[], trainable: boolean): CookbookMessage[] => messages.map((message) => ({ ...message, trainable }));

const short = (text: string): string => (text.length <= SAMPLE_CHARS ? text : `${text.slice(0, SAMPLE_CHARS)} [...]`);

const uncheckedCompletion = (replayed: Replayed, at: number): boolean => {
	const targetText = windowText(replayed.targets[at] ?? []);
	const claimsDone = /\b(?:task (?:is )?complete|objective (?:is )?(?:complete|achieved)|I (?:have )?(?:finished|completed)|climbed back out)\b/i.test(targetText);

	const checked = replayed.messages
		.slice(Math.max(0, at - 3), at)
		.some((prior) => prior.role === "toolResult" && !prior.isError && /\b(?:inventory|health|crosshair|hotbar|onGround|around|visibleSurfaces)\b/i.test(windowText(historyMessage(prior) ?? [])));

	return claimsDone && !checked;
};

type Fit = Extract<Window, { start: number }>;

/** Why the turn of message `at` is left untrained for what it does, if it is: it gave up or only chatted (`withheld`), or claims a completion nothing checked. */
const untrainedFate = (replayed: Replayed, at: number, requireCompletionCheck: boolean): TurnNote["fate"] | undefined =>
	replayed.withheld?.get(at) ?? (requireCompletionCheck && uncheckedCompletion(replayed, at) ? "unchecked" : undefined);

/** The note on the turn of `window`, and the messages before it, when it has a window that fits. */
type Noted = { readonly note: TurnNote; readonly before?: CookbookMessage[] };

const noteOf = (replayed: Replayed, window: Window, seen: (at: number) => string, maxTokens: number, keepFlagged: boolean, requireCompletionCheck: boolean): Noted => {
	const { run, messages, history, open, summaries } = replayed;
	const at = window.at;
	const message = messages[at];
	const base = { run, at, textOnly: isTextOnly(message), thinking: thinkingChars(message), recovery: recovers(messages, at), missing: [] };

	if (replayed.tail !== undefined && (message?.timestamp ?? 0) >= replayed.tail) return { note: { ...base, fate: "tail" } };

	if ("unfit" in window || window.tokens + (replayed.targetCounts[at] ?? 0) > maxTokens || message?.role !== "assistant") return { note: { ...base, fate: "unfit" } };
	const untrained = untrainedFate(replayed, at, requireCompletionCheck);

	if (untrained !== undefined) return { note: { ...base, fate: untrained } };

	if ((replayed.trained[at] ?? 0) === 0) return { note: { ...base, fate: "empty" } };
	const summary = window.compaction === null ? undefined : summaries[window.compaction]?.message;
	const before = [...open, ...(summary === undefined ? [] : [summary]), ...history.slice(window.start, at).flatMap((forms) => forms ?? [])];
	const missing = missingContext(message, windowText(before), seen(at));

	if (missing.length === 0) return { note: { ...base, fate: "kept" }, before };

	const sample = {
		target: short(windowText(replayed.targets[at] ?? [])),
		summary: summary === undefined ? null : short(windowText([summary])),
		recent: short(windowText(before.slice(-3)).slice(-SAMPLE_CHARS)),
	};

	return { note: { ...base, fate: keepFlagged ? "kept" : "flagged", missing, sample }, before };
};

/** One example per kept turn: its window, then its target, the only message it trains on. */
const perTurn = (replayed: Replayed, notes: readonly Noted[]): Example[] =>
	notes.flatMap(({ note, before }) => {
		if (note.fate !== "kept" || before === undefined) return [];
		const window = replayed.windows.find((candidate): candidate is Fit => candidate.at === note.at && "start" in candidate);
		const trained = replayed.trained[note.at] ?? 0;

		return [
			{
				messages: [...marked(before, false), ...marked(replayed.targets[note.at] ?? [], true)],
				meta: { run: replayed.run, kind: "turn", turns: [note.at], tokens: (window?.tokens ?? 0) + (replayed.targetCounts[note.at] ?? 0), trained },
			},
		];
	});

/**
 * One example per segment, the turns between two compactions, which share one prefix: its window up to its last kept turn, training on its own kept turns. A segment
 * ends at a turn that is not kept for being after the tail or too big; a flagged turn stays in the history untrained.
 */
const perSegment = (replayed: Replayed, notes: readonly { readonly note: TurnNote }[]): Example[] => {
	const { windows, counts, summaries, open, history, run } = replayed;
	const fates = new Map(notes.map(({ note }) => [note.at, note.fate]));
	const segments = new Map<string, Fit[]>();

	for (const window of windows) {
		const fate = fates.get(window.at);

		if (!("start" in window) || fate === "tail" || fate === "unfit") continue;
		const key = `${window.compaction}/${window.start}`;

		segments.set(key, [...(segments.get(key) ?? []), window]);
	}

	return [...segments.values()].flatMap((segment): Example[] => {
		const first = segment[0];
		const last = segment.findLast((window) => fates.get(window.at) === "kept");

		if (first === undefined || last === undefined) return [];
		const trained = new Set(segment.flatMap((window) => (fates.get(window.at) === "kept" ? [window.at] : [])));

		if (trained.size === 0) return [];
		const summary = first.compaction === null ? undefined : summaries[first.compaction];
		const body = history.slice(first.start, last.at + 1).flatMap((forms, offset) => marked(forms ?? [], trained.has(first.start + offset)));
		const tokens = last.tokens + (counts[last.at] ?? 0);
		const trainedTokens = [...trained].reduce((total, at) => total + (replayed.trained[at] ?? 0), 0);

		return [
			{
				messages: [...marked(open, false), ...(summary === undefined ? [] : marked([summary.message], false)), ...body],
				meta: { run, kind: "segment", turns: [...trained], tokens, trained: trainedTokens },
			},
		];
	});
};

/** The examples of a replayed run and a note on each of its target turns. */
export type Cut = { readonly examples: Example[]; readonly notes: TurnNote[] };

export const cutExamples = (replayed: Replayed, unit: "turn" | "segment", maxTokens: number, keepFlagged: boolean, requireCompletionCheck = false): Cut => {
	const texts = replayed.history.map((forms) => windowText(forms ?? []));
	let length = 0;
	const ends = texts.map((text) => (length += text.length + 1));
	const full = texts.join("\n");
	const seen = (at: number): string => full.slice(0, at === 0 ? 0 : ends[at - 1]);
	const notes = replayed.windows.map((window) => noteOf(replayed, window, seen, maxTokens, keepFlagged, requireCompletionCheck));

	return { examples: unit === "turn" ? perTurn(replayed, notes) : perSegment(replayed, notes), notes: notes.map(({ note }) => note) };
};

const summaryOrder = (example: Example): string =>
	createHash("sha256")
		.update(`summary-v1/${example.meta.run}/${example.meta.turns.join(",")}`)
		.digest("hex");

/** Caps summary supervision by trained tokens; conditioning summaries are never removed from action examples. */
export const capSummaryShare = (candidates: readonly Example[], share: number): Example[] => {
	const actionTokens = candidates.filter((example) => example.meta.kind !== "summary").reduce((sum, example) => sum + example.meta.trained, 0);
	const budget = share === 1 ? Number.POSITIVE_INFINITY : (actionTokens * share) / (1 - share);
	let summaryTokens = 0;

	const summaries = candidates.filter((example) => example.meta.kind === "summary").toSorted((a, b) => summaryOrder(a).localeCompare(summaryOrder(b)));

	const selected = new Set(
		summaries.filter((example) => {
			if (summaryTokens + example.meta.trained > budget) return false;
			summaryTokens += example.meta.trained;

			return true;
		}),
	);

	return candidates.filter((example) => example.meta.kind !== "summary" || selected.has(example));
};
