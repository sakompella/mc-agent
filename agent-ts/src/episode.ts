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

/** An owner message and when the harness read it from the steer file (about 100 ms after it was written). */
export type Steer = { line: string; arrivedAtMs: number };

/** How long each phase of a step took, in ms. A phase the step never reached is null: a steered step has no `send_ms` when its pulse was released first. */
export type Phases = {
	/** Waiting for a frame with a new id. */
	see_ms: number;
	/** The model call. */
	ask_ms: number;
	/** From the reply to the committed decision. */
	act_ms: number;
	/** The bridge request that starts the pulse. */
	send_ms: number | null;
	/** From the request to the end of the pulse and its settle time. */
	wait_ms: number | null;
	/** From the end of the wait to the next step being created. */
	report_ms: number | null;
	/** `see` start to `report` end. */
	step_ms: number | null;
	/** The age of the frame when the request went out, and when the control was sent. The bridge's own age at fetch is `frame_age_ms`. */
	frame_age_at_ask_ms: number;
	frame_age_at_send_ms: number | null;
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
	/** `call` is the id of this step's line in `calls.jsonl`, which has the whole request and response. */
	call: string;
	frame_file: string;
	frame_sha256: string;
	stop_reason: string | null;
	model_id: string | null;
	request_id: string | null;
	/** Why the reply became a `stop`: `unparsable reply` or `invalid action`. Null when it parsed. */
	parse_error: string | null;
	/** The readable summary of the model's thinking, when the request asked for one and the model thought. */
	thinking_summary: string | null;
	/** The owner messages this step's request carried, and when each arrived. */
	steer: { line: string; arrived_at: string }[];
	phases: Phases;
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
	version: 4,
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
