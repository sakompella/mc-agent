import type { Applied, Outcome, SlotGroup } from "./types.ts";

/** A mouse button of the game: `attack` (left) or `use` (right). */
export type Button = "attack" | "use";

/** A key pressed once. `hotbar-N` selects hotbar slot N. */
export type Key = "inventory" | "close-screen" | "drop" | "respawn" | "hotbar-1" | "hotbar-2" | "hotbar-3" | "hotbar-4" | "hotbar-5" | "hotbar-6" | "hotbar-7" | "hotbar-8" | "hotbar-9";

/** A button clicked once, a button held for `durationMs` (1 to 10 000), or one key pressed. */
export type InteractInput = { click: Button } | { hold: Button; durationMs: number } | { key: Key };

/** A slot of the open menu by its group and index there, or a point of the frame in fractions 0 to 1 from its top left. */
export type GuiTarget = { group: SlotGroup; index: number } | { x: number; y: number };

/** `screen` is the `screen.id` of the observation the click was chosen on. `button` is `left` by default; `shift` holds shift for the click. */
export type ClickArgs = { target: GuiTarget; button?: "left" | "right"; shift?: boolean; screen: number };

export type InteractRequest = { kind: "interact"; input: InteractInput } | ({ kind: "gui.click" } & ClickArgs);

export type InteractCore = {
	/** Clicks or holds a button, or presses one key. A click or a key resolves when the client applied it; a hold replaces the running hold or move and resolves when it ends, with how it ended. */
	interact(input: InteractInput): Promise<Outcome<Applied>>;
	readonly gui: {
		/** Clicks a slot or a point of the open screen as a mouse does, and resolves when the client applied the click. A click on a screen other than `screen` is `StaleScreen`. */
		click(args: ClickArgs): Promise<Outcome<Applied>>;
	};
};

export const interactCore = (act: (request: InteractRequest) => Promise<Outcome<Applied>>): InteractCore => ({
	interact: (input) => act({ kind: "interact", input }),
	gui: Object.freeze({ click: (args: ClickArgs) => act({ kind: "gui.click", ...args }) }),
});
