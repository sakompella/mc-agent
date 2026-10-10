import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { StepDetails } from "./tools.ts";

/** The line shape of a step log, which `liveeval/run.py` reads. The v0.1 Python agent wrote the same keys. */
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
	usage: Record<string, unknown> | null;
	error: string | null;
};

const TIMEOUT = /time(d)? ?out/i;

/** Local time without a zone, as Python's `datetime.now().isoformat(timespec="milliseconds")`. */
export const localIso = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

/** The usage object the API reports, as the Python log has it. `thinking_tokens` is the count that shows how hard it thought. */
const anthropicUsage = (message: AssistantMessage): Record<string, unknown> => ({
	input_tokens: message.usage.input,
	output_tokens: message.usage.output,
	cache_read_input_tokens: message.usage.cacheRead,
	cache_creation_input_tokens: message.usage.cacheWrite,
	output_tokens_details: { thinking_tokens: message.usage.reasoning ?? 0 },
});

const isStep = (details: unknown): details is StepDetails => typeof details === "object" && details !== null && (details as { kind?: unknown }).kind === "step";

const messageOf = (entry: EntryRecord): Message | undefined => entry.model?.[0];

/** A call the harness refused before the tool ran, such as an amount outside the fixed set. Nothing is sent. */
function rejectedCall(message: ToolResultMessage, usage: Record<string, unknown> | null, frameId: number | null, previousAt: number): LogLine {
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
 * exactly one line per step.
 */
export function logLines(entries: readonly EntryRecord[]): LogLine[] {
	const lines: LogLine[] = [];
	const usageByCall = new Map<string, Record<string, unknown>>();
	let lastFrameId: number | null = null;
	let previousAt = 0;
	for (const entry of entries) {
		const message = messageOf(entry);
		if (message === undefined) continue;
		if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall" && block.arguments.error === undefined) usageByCall.set(block.id, anthropicUsage(message));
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
		} else if (message.role === "toolResult" && !isStep(message.details)) {
			if (message.isError) lines.push(rejectedCall(message, usageByCall.get(message.toolCallId) ?? null, lastFrameId, previousAt));
		} else if (message.role === "toolResult" && isStep(message.details)) {
			const d = message.details;
			lastFrameId = d.nextFrameId ?? lastFrameId;
			lines.push({
				t: localIso(d.atMs),
				frame_id: d.frameId,
				frame_age_ms: d.frameAgeMs,
				dropped_stale: d.dropped,
				timeout: TIMEOUT.test(d.error ?? ""),
				control: d.control,
				amount: d.amount,
				reason: d.reason,
				latency_ms: d.latencyMs,
				usage: usageByCall.get(message.toolCallId) ?? null,
				error: d.error,
			});
		}
		previousAt = message.timestamp;
	}
	return lines;
}

export const toJsonl = (lines: readonly LogLine[]): string => lines.map((line) => `${JSON.stringify(line)}\n`).join("");
