import type { JsonObject } from "@earendil-works/pi-durable";
import type { LogLine, Phases } from "./episode.ts";

/** Local time without a zone, as Python's `datetime.now().isoformat(timespec="milliseconds")`. */
export const localIso = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

export const thinkingTokens = (usage: JsonObject | null): number | null => {
	const details = usage?.output_tokens_details as { thinking_tokens?: unknown } | undefined;
	return typeof details?.thinking_tokens === "number" ? details.thinking_tokens : null;
};

/** The log file: one JSON line per decision, ready for `liveeval/run.py`. */
export const toJsonl = (lines: readonly LogLine[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

export type SeeAskTrace = { seeStartMs: number; seeEndMs: number; askStartMs: number; askEndMs: number };
/** The times of the phases up to the decision, in wall clock ms. */
export type ActTrace = SeeAskTrace & { actAtMs: number };
type FrameTimes = { fetchedAtMs: number; ageMsAtFetch: number };
type SentTimes = { sendStartMs: number; sentAtMs: number; waitEndMs: number; reportAtMs: number };

/** The phase durations of a step. `sent` is only known once the step has reported, so before that the later phases are null. */
export const phasesOf = (trace: ActTrace, frame: FrameTimes, sent?: SentTimes): Phases => ({
	see_ms: trace.seeEndMs - trace.seeStartMs,
	ask_ms: trace.askEndMs - trace.askStartMs,
	act_ms: trace.actAtMs - trace.askEndMs,
	send_ms: sent === undefined ? null : sent.sentAtMs - sent.sendStartMs,
	wait_ms: sent === undefined ? null : sent.waitEndMs - sent.sentAtMs,
	report_ms: sent === undefined ? null : sent.reportAtMs - sent.waitEndMs,
	step_ms: sent === undefined ? null : sent.reportAtMs - trace.seeStartMs,
	frame_age_at_ask_ms: Math.round(frame.ageMsAtFetch + trace.askStartMs - frame.fetchedAtMs),
	frame_age_at_send_ms: sent === undefined ? null : Math.round(frame.ageMsAtFetch + sent.sentAtMs - frame.fetchedAtMs),
});
