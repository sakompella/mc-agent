import type { Frame } from "./bridge.ts";
import type { RunningAction } from "./episode.ts";

/** Content blocks of the events the harness appends to the transcript as user messages. */
export type EventContent = ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: "image/png" })[];

export const label = (action: Pick<RunningAction, "control" | "amount">): string =>
	action.amount === null ? action.control : `${action.control} ${action.amount}`;

const frameBlock = (frame: Frame) => ({ type: "image" as const, data: Buffer.from(frame.png).toString("base64"), mimeType: "image/png" as const });
const withFrame = (text: string, frame: Frame | null): EventContent =>
	frame === null ? [{ type: "text", text: `${text} No new frame yet.` }] : [{ type: "text", text: `${text} Newest frame attached.` }, frameBlock(frame)];

/** The tool result of `act`: it answers the call at once and says what ran and what it replaced. */
export function runningResult(action: RunningAction, replaced: RunningAction | null, nowMs: number): string {
	const base = `running: ${label(action)}, id ${action.id}.`;
	if (replaced === null) return base;
	const seconds = ((nowMs - replaced.startedAtMs) / 1000).toFixed(1);
	return `${base} It replaced id ${replaced.id} (${label(replaced)}, running for ${seconds} s): the keys were released and id ${replaced.id} will not report.`;
}

export const doneEvent = (action: Pick<RunningAction, "id" | "control" | "amount">, frame: Frame | null): EventContent =>
	withFrame(`done: id ${action.id}, ${label(action)}.`, frame);

export const failedEvent = (action: Pick<RunningAction, "id" | "control" | "amount">, why: string, frame: Frame | null): EventContent =>
	withFrame(`failed: id ${action.id}, ${label(action)}: ${why}. Nothing may have moved.`, frame);

const FAILED = /^failed: id (\d+),/;
/** The id of the action a `failed` event reports, for the log. Null for any other event. */
export function failedActionId(text: string): number | null {
	const match = FAILED.exec(text);
	return match === null ? null : Number(match[1]);
}

const OBJECTIVE = /^objective:\s*/i;
/** What the owner typed, as an event. A line that starts with `objective:` replaces the objective. */
export function steerEvent(line: string, frame: Frame | null): EventContent {
	const objective = OBJECTIVE.test(line);
	const text = objective ? `New objective from the owner: ${line.replace(OBJECTIVE, "")}` : `Message from the owner: ${line}`;
	return withFrame(text, frame);
}

export const nudgeText = "No action is running. Call act to choose the next control, or done if the objective is reached.";
