import { defineDoc, type JsonObject } from "@earendil-works/pi-durable";
import type { Remembered } from "./prompt.ts";

export type Outcome = "reached" | "time" | "steps" | "stopped";

/** The pulse that may still be running. A newer step or a steering message replaces it, so there is never more than one. */
export type RunningAction = {
	id: number;
	control: string;
	amount: number | null;
	startedAtMs: number;
};

/** One line of the step log, in the keys of the Python logs. A step that was never sent keeps its line. */
export type LogLine = {
	t: string;
	frame_id: number;
	frame_age_ms: number;
	dropped_stale: boolean;
	timeout: boolean;
	control: string;
	amount: number | null;
	reason: string;
	latency_ms: number;
	usage: JsonObject | null;
	/** Thinking tokens of the call, from `usage.output_tokens_details.thinking_tokens`. Null when the API did not say. */
	thinking_tokens: number | null;
	error: string | null;
	frame_bytes: number;
	/** The step number, so a failed send can fill the `error` of its line. */
	step: number;
	/** Set when an owner message replaced this decision before it was sent. */
	superseded?: true;
};

/** Everything the steps need to resume after a restart. Times are wall clock. */
export type EpisodeState = {
	objective: string;
	logPath: string;
	startedAtMs: number;
	deadlineMs: number;
	maxSteps: number;
	/** Decisions made so far, dropped ones included. A sent action gets this number as its id. */
	step: number;
	/** Counts the owner messages that replaced the pending decision. A step of an older round never sends. */
	round: number;
	/** Lines of the steer file already handled. */
	steersRead: number;
	/** The pulse the player is carrying out, or null. */
	action: RunningAction | null;
	/** The last steps that were sent, oldest first. They go into the next request. */
	memory: Remembered[];
	lines: LogLine[];
	outcome: Outcome | null;
};

export const EpisodeDoc = defineDoc<EpisodeState>({
	kind: "clef.episode",
	version: 3,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({
		objective: "",
		logPath: "",
		startedAtMs: 0,
		deadlineMs: 0,
		maxSteps: 0,
		step: 0,
		round: 0,
		steersRead: 0,
		action: null,
		memory: [],
		lines: [],
		outcome: null,
	}),
});
