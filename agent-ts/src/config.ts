import type { Clock, Game } from "./bridge.ts";
import type { Brain, ModelSpec } from "./model.ts";
import type { Prompts } from "./prompt.ts";
import type { Recorder } from "./runlog.ts";

export type LoopConfig = {
	/** A model call that takes longer than this fails (timeout) or, if it still answers, is not sent. `CALL_LIMIT_S` in v0.1. */
	callLimitMs: number;
	/** Wait after a pulse so the next frame shows its result. `SETTLE_S` in v0.1. */
	settleMs: number;
	/** How long one wait for a new frame lasts before the step checks whether it is still wanted. */
	frameWaitMs: number;
};
export const DEFAULT_LOOP: LoopConfig = { callLimitMs: 8000, settleMs: 150, frameWaitMs: 1000 };

export type Deps = {
	game: Game;
	clock: Clock;
	config: LoopConfig;
	brain: Brain;
	model: ModelSpec;
	prompts: Prompts;
	recorder: Recorder;
};
