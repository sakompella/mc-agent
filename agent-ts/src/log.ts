import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { failedActionId } from "./events.ts";
import type { StepDetails } from "./tools.ts";

/** The line shape of the Python agent's logs, which `agent/live_eval.py` reads. */
export type LogLine = {
	t: string;
	frame_id: number | null;
	frame_age_ms: number;
	dropped_stale: boolean;
	timeout: boolean;
	control: string;
	amount: number | null;
	reason: string;
	latency_ms: number;
	usage: Record<string, number> | null;
	error: string | null;
};

const TIMEOUT = /time(d)? ?out/i;

/** Local time without a zone, as Python's `datetime.now().isoformat(timespec="milliseconds")`. */
export const localIso = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

const anthropicUsage = (message: AssistantMessage): Record<string, number> => ({
	input_tokens: message.usage.input,
	output_tokens: message.usage.output,
	cache_read_input_tokens: message.usage.cacheRead,
	cache_creation_input_tokens: message.usage.cacheWrite,
});

const isStep = (details: unknown): details is StepDetails => typeof details === "object" && details !== null && (details as { kind?: unknown }).kind === "step";

const firstText = (content: string | readonly { type: string; text?: string }[]): string =>
	typeof content === "string" ? content : (content.find((block) => block.type === "text")?.text ?? "");

const messageOf = (entry: EntryRecord): Message | undefined => entry.model?.[0];

/** A call the harness refused before the tool ran, such as an amount outside the fixed set. Nothing is sent. */
function rejectedCall(message: ToolResultMessage, usage: Record<string, number> | null, frameId: number | null, previousAt: number): LogLine {
	const first = message.content.find((block) => block.type === "text");
	return {
		t: localIso(message.timestamp),
		frame_id: frameId,
		frame_age_ms: 0,
		dropped_stale: false,
		timeout: false,
		control: "invalid",
		amount: null,
		reason: "",
		latency_ms: Math.max(0, message.timestamp - previousAt),
		usage,
		error: (first?.type === "text" ? first.text : "rejected call").slice(0, 300),
	};
}

/**
 * One line per decision, derived from the transcript. A failed model call is a line too, so timeouts and errors
 * count as in the Python logs. The transcript is the source of truth: a run that resumed after a crash still gets
 * exactly one line per step. A pulse that failed to send reports it in a later event, which fills the `error` of its line.
 */
export function logLines(entries: readonly EntryRecord[]): LogLine[] {
	const lines: LogLine[] = [];
	const lineOfStep = new Map<number, LogLine>();
	const usageByCall = new Map<string, Record<string, number>>();
	let lastFrameId: number | null = null;
	let previousAt = 0;
	for (const entry of entries) {
		const message = messageOf(entry);
		if (message === undefined) continue;
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") usageByCall.set(block.id, anthropicUsage(message));
			if (message.stopReason === "error") {
				const error = (message.errorMessage ?? "model error").slice(0, 300);
				lines.push({
					t: localIso(message.timestamp),
					frame_id: lastFrameId,
					frame_age_ms: 0,
					dropped_stale: false,
					timeout: TIMEOUT.test(error),
					control: "stop",
					amount: null,
					reason: "",
					latency_ms: Math.max(0, message.timestamp - previousAt),
					usage: anthropicUsage(message),
					error,
				});
			}
		} else if (message.role === "user") {
			const failed = failedActionId(firstText(message.content));
			const line = failed === null ? undefined : lineOfStep.get(failed);
			if (line !== undefined) line.error = firstText(message.content).slice(0, 300);
		} else if (message.role === "toolResult" && !isStep(message.details)) {
			if (message.isError) lines.push(rejectedCall(message, usageByCall.get(message.toolCallId) ?? null, lastFrameId, previousAt));
		} else if (message.role === "toolResult" && isStep(message.details)) {
			const d = message.details;
			lastFrameId = d.frameId ?? lastFrameId;
			const line: LogLine = {
				t: localIso(d.atMs),
				frame_id: d.frameId,
				frame_age_ms: d.frameAgeMs,
				dropped_stale: d.dropped,
				timeout: false,
				control: d.control,
				amount: d.amount,
				reason: d.reason,
				latency_ms: d.latencyMs,
				usage: usageByCall.get(message.toolCallId) ?? null,
				error: d.error,
			};
			lines.push(line);
			lineOfStep.set(d.step, line);
		}
		previousAt = message.timestamp;
	}
	return lines;
}

export const toJsonl = (lines: readonly LogLine[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
