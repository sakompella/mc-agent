import { defineDoc } from "@earendil-works/pi-durable";
import type { FrameMeta } from "./bridge.ts";

export type Outcome = "reached" | "time" | "steps" | "stopped";

/** The one action whose pulse may still be running. A newer act replaces it, so there is never more than one. */
export type RunningAction = {
	id: number;
	control: string;
	amount: number | null;
	startedAtMs: number;
};

/** Everything the tools and the pulse task need to resume after a restart. Times are wall clock. */
export type EpisodeState = {
	objective: string;
	logPath: string;
	startedAtMs: number;
	deadlineMs: number;
	maxSteps: number;
	/** Decisions made so far, dropped ones included. An accepted act gets this number as its id. */
	step: number;
	/** The newest frame put in front of the model: the first frame, a done event or a steering event. */
	frame: FrameMeta | null;
	/** The pulse the model may still be waiting for, or null. */
	action: RunningAction | null;
	/** How many times the harness woke an idle model by itself. */
	nudges: number;
	outcome: Outcome | null;
};

export const EpisodeDoc = defineDoc<EpisodeState>({
	kind: "clef.episode",
	version: 2,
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
		frame: null,
		action: null,
		nudges: 0,
		outcome: null,
	}),
});
