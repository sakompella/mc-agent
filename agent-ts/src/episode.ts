import { defineDoc } from "@earendil-works/pi-durable";
import type { FrameMeta } from "./bridge.ts";

export type Outcome = "reached" | "time" | "steps" | "stopped";

/** Everything the tools need to resume after a restart. Times are wall clock. */
export type EpisodeState = {
	objective: string;
	logPath: string;
	startedAtMs: number;
	deadlineMs: number;
	maxSteps: number;
	/** Decisions made so far, dropped ones included. */
	step: number;
	/** The newest frame the model was shown. */
	frame: FrameMeta | null;
	outcome: Outcome | null;
};

export const EpisodeDoc = defineDoc<EpisodeState>({
	kind: "clef.episode",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ objective: "", logPath: "", startedAtMs: 0, deadlineMs: 0, maxSteps: 0, step: 0, frame: null, outcome: null }),
});
