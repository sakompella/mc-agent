import type { Clock, Game } from "./bridge.ts";
import type { FrameWindow } from "./context.ts";

export type LoopConfig = {
	/** A decision older than this, counted from the frame it was made on, is not sent. */
	staleLimitMs: number;
	/** Wait after a pulse so the next frame shows its result. */
	settleMs: number;
	frameWaitMs: number;
	frameWindow: FrameWindow;
};
export const DEFAULT_LOOP: LoopConfig = { staleLimitMs: 8000, settleMs: 150, frameWaitMs: 3000, frameWindow: { max: 16, batch: 8 } };

export type Deps = {
	game: Game;
	clock: Clock;
	config: LoopConfig;
};
