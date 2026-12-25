import type { Result } from "better-result";
import type {
	After,
	AimArgs,
	Applied,
	Button,
	Changed,
	ClickArgs,
	Displacement,
	Failure,
	FairState,
	Held,
	InteractInput,
	LookArgs,
	MoveArgs,
	PlumbingError,
	ScreenKind,
	Slot,
	SlotGroup,
	Stack,
} from "./public.ts";
import type { EventBody } from "./public-events.ts";

/** The `after` of a move or a held button: an `After`, with `moved`, how far the feet went, when the client reported it. */
export type HeldAfter = After & { moved?: Displacement };

/** A bot action's result: the core result, and `after`, which resolves once a frame shows the input (after a hold, once its `settled` did). It never rejects. */
export type BotResult<T, A extends After = After> = T & { readonly after: Promise<BotOutcome<A>> };

/**
 * What ends a bot step early unless its `guards` turn it off: health falls, air falls, another screen opens, or the death screen; and, for a step that holds move keys,
 * on the near ground of the height grid, along each way a key walks, up to three blocks ahead: `lava`, `water` (unless the feet are in water already) and `drop`
 * (ground more than 3 blocks below the feet, in a column with no fluid). A step that walks out of lava the feet stand in is not ended by that lava or by its burns.
 */
export type Guard = "damage" | "air" | "screen" | "death" | "water" | "lava" | "drop";

/** The guards a bot step keeps: each is on unless set to false. */
export type Guards = { readonly [G in Guard]?: boolean };

/**
 * What ended a bot step: a guard; `until`, its condition (for `mine`, its first block breaking; for `eat`, hunger rising or the food's count falling); `limit`, its `maxMs`;
 * `blocked`, a walk whose feet stopped moving; `done`, a run of clicks or keys that went through (for `gather`, as many blocks as asked for); `no-result`, a craft whose grid made nothing, its stacks moved back out;
 * `cancelled`, the step's `signal` aborted, its keys released at once; `no-target`, a `gather` that saw no more of its block to reach.
 */
export type StepEnd = Guard | "until" | "limit" | "blocked" | "done" | "no-result" | "cancelled" | "no-target";

/** A hit the player took during a step: why, how much health it took, and what hit the player when a frame showed it (`attacker`, as in the `hurt` event). */
export type Hurt = Omit<Extract<EventBody, { kind: "hurt" }>, "kind">;

/** How a step ended, with `hurt`, the hits it was ended by, when `endedBy` is `damage`: `[]` when the client had not yet reported one a moment after the step ended. */
export type Ending = { endedBy: Exclude<StepEnd, "damage"> } | { endedBy: "damage"; hurt: readonly Hurt[] };

/** A dropped item a pickup wait showed; `name` is there when the run has the `itemNames` read. */
export type Dropped = { name?: string };

/**
 * What the `after` of `hold`, `walk` and `eat` resolves to: a `HeldAfter`, with what ended the step (`blocked` only for `walk`), `changed` being since the frame before its first input.
 * `unguarded` is there when the `water`, `lava` and `drop` guards of a step that walks could not look at some frame on the way, which showed no near ground, as behind an open map.
 */
export type StepAfter = HeldAfter & Ending & { unguarded?: true };

/** What `mine`'s `after` resolves to: a `StepAfter`, with `broke`, whether it saw its block break (it ended `until`), and `dropped`, the dropped items the frames of its pickup wait showed, at most at once; `[]` when none was seen. */
export type MineAfter = StepAfter & { broke: boolean; dropped: readonly Dropped[] };

/** Why `gather` gave up on a block: its walk was `blocked` even with a jump, its distance stopped shrinking (`no-progress`), the block went out of view on the way (`lost`), it could not be brought under the crosshair within reach (`unreachable`), the block broke but no drop reached the inventory (`no-pickup`), the best tool held cannot harvest it (`no-tool`), or the walk to the block or onto its drop met the `water`, `lava` or `drop` guard. */
export type SkipReason = "blocked" | "no-progress" | "lost" | "unreachable" | "no-pickup" | "no-tool" | "water" | "lava" | "drop";

/** A block `gather` skipped: why, and its distance in whole blocks when it was last seen within twelve. */
export type Skipped = { reason: SkipReason; blocks?: number };

/** `gather`'s options: `count` blocks (1 by default), `maxMs` (60 000 by default), `guards`, `until` (checked on each frame, with `changed` since the call), and `signal`. */
export type GatherOptions = StepControl & { count?: number; maxMs?: number; until?: Until };

/** What `gather`'s `after` resolves to: a `StepAfter` (`changed` since the call), with `got`, the blocks it mined and picked up, `gained`, what the inventory gained in all, `tried`, the blocks it went for, and `skipped`, those it gave up on, and `leaves`, how many blocks of leaves it broke on the line to a block. */
export type GatherAfter = StepAfter & { got: number; gained: readonly Stack[]; tried: number; skipped: readonly Skipped[]; leaves: number };

/** What the `after` of `equip`, `moveItem`, `quickMove` and `craft` resolves to: an `After` with what ended the step. They move and hold nothing. */
export type ClickAfter = After & Ending;

/** A bot step's result: the `Applied` of its first input, with `ended` that of its last, resolved once its keys are up, and `after`, which never rejects. */
export type StepResult<A extends After = StepAfter> = Applied & { readonly after: Promise<BotOutcome<A>> };

/** A condition a held step checks on each frame: what the frame shows a player, and what changed since the frame before the step. */
export type Until = (seen: { state: FairState; changed: Changed }) => boolean | Promise<boolean>;

/**
 * What every bot step takes besides its own options: `guards` turns guards off, and `signal` ends the step when it aborts, as `cancelled`, with its keys released at once. A step called with a signal that
 * is already aborted sends nothing and fails `Aborted`. The click steps (`equip`, `moveItem`, `quickMove`, `craft`) are a few clicks that take well under a second: they look at the signal before their
 * first input and then finish, so an abort never leaves a stack on the cursor or a screen open.
 */
export type StepControl = { guards?: Guards; signal?: AbortSignal };

/** `maxMs` is a positive safe integer. */
export type StepOptions = StepControl & { until?: Until; maxMs: number };

/** The move keys of a held move: `MoveArgs` without its duration. */
export type MoveKeys = Omit<MoveArgs, "durationMs">;

/** The keys `walk` and `hold` take: each is released unless given, `forward` and `strafe` being 0. */
export type WalkKeys = Partial<MoveKeys>;

/** `mine`'s options: `maxMs` (10 000 unless given), `pickupMs`, how long to wait for the drop to reach the inventory once the crosshair left the block (1500 unless given, 0 not at all), and `guards`. */
export type MineOptions = StepControl & { maxMs?: number; pickupMs?: number };

/** `surface`'s options: `maxMs` (15 000 by default), `guards` (the `air` and `damage` guards are off unless `guards` turns them on) and `signal`. */
export type SurfaceOptions = StepControl & { maxMs?: number };

/** A slot of the open menu, or with no menu open of the player's own inventory, by its group and index there. */
export type SlotPlace = { group: SlotGroup; index: number };

/** A crafting pattern: up to three rows of up to three item ids (`oak_log`), null for an empty cell, laid from the grid's top left. */
export type CraftGrid = readonly (readonly (string | null)[])[];

/**
 * Why a bot step was refused before any input was sent, besides a `PlumbingError`: no stack of `item` is in the inventory (or too few for a craft);
 * the open screen is not one the step works from; nothing within reach is under the crosshair (or the run has the crosshair read off).
 */
export type BotRefusal =
	| { kind: "NoItem"; phase: "validation"; item: string; message: string }
	| { kind: "WrongScreen"; phase: "validation"; screen?: ScreenKind; message: string }
	| { kind: "NoTarget"; phase: "validation"; reason: "read-off" | "nothing" | "out-of-reach"; message: string }
	| { kind: "Aborted"; phase: "validation"; message: string };

/** What a bot step fails with before the bot says more of it: `BotError` is this with a `code` and a `hint`. */
export type BotProblem = PlumbingError | BotRefusal;

/** Every bot error carries a `code` from a closed set, and a `hint` for the next call. */
export type BotError = BotProblem & Failure;

export type BotOutcome<T> = Result<T, BotError>;

/**
 * The porcelain tier, built on `core` alone. Each action observes, sends the core action, resolves when the core action does, and observes again once a frame shows its input:
 * `after` starts at once, so an input sent before it resolves can show in its frame. The steps (`hold` to `craft`) run several core inputs, are guarded, and say in `after` what ended them.
 */
export type Bot = {
	/** The newest frame's id and what it shows a player, with every helper read the run has on. */
	observe(): Promise<BotOutcome<{ frame: string; state: FairState }>>;
	move(args: MoveArgs): Promise<BotOutcome<BotResult<Held, HeldAfter>>>;
	/** `core.look`'s relative turn, then `after`. */
	look(args: LookArgs): Promise<BotOutcome<BotResult<Applied>>>;
	/** `core.aim`'s absolute direction, then `after`. */
	aim(args: AimArgs): Promise<BotOutcome<BotResult<Applied>>>;
	interact<I extends InteractInput>(input: I): Promise<BotOutcome<I extends { hold: Button } ? BotResult<Held, HeldAfter> : BotResult<Applied>>>;
	readonly gui: { click(args: ClickArgs): Promise<BotOutcome<BotResult<Applied>>> };
	/** Holds a button or move keys until `until` holds, a guard fires or `maxMs` pass. With the crosshair on an entity in view, `attack` clicks at the held item's attack cooldown instead of holding, as the game hits once per click. */
	hold(action: Button | WalkKeys, options: StepOptions): Promise<BotOutcome<StepResult>>;
	/** Holds attack on what the crosshair meets within reach until the first block breaks (the crosshair is on another block or nothing, its target leaves reach or is farther, or the inventory gains an item), then waits up to `pickupMs` (1500 by default, 0 not at all) for the drop to reach the inventory. `maxMs` is 10 000 by default. `after.broke` says whether a block broke, `after.dropped` names the dropped items seen. */
	mine(options?: MineOptions): Promise<BotOutcome<StepResult<MineAfter>>>;
	/** Swims up out of water: looks straight up and holds jump until the head is out of the water (no air shown, or the air rising), and forward too once 2 s of jump alone have not brought it out. `endedBy` is `until` once out, else `limit` at `maxMs` (15 000 by default); the `air` and `damage` guards are off unless `guards` turns them on. */
	surface(options?: SurfaceOptions): Promise<BotOutcome<StepResult>>;
	/** Holds the move keys (`forward` and `strafe` are 0 unless given) until the feet stop moving, `until` holds, a guard fires or `maxMs` pass, for example `walk({ forward: 1, maxMs: 2000 })`. */
	walk(args: WalkKeys & StepOptions): Promise<BotOutcome<StepResult>>;
	/** Selects the hotbar slot holding `name`; from the inventory, opens it, moves the stack into an empty hotbar slot (or the selected one, swapping) with clicks, closes it and selects it. From the game screen. */
	equip(name: string, options?: StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/** Equips `name` unless it is selected, and holds use until hunger rises or the selected stack shrinks. `maxMs` is 3000 by default. */
	eat(name: string, options?: Partial<Omit<StepOptions, "until">>): Promise<BotOutcome<StepResult>>;
	/**
	 * Collects up to `count` (1 by default) blocks of the game id `id` (`oak_log`) from what the frames show, until `maxMs` (60 000 by default), a guard (but `water`, `lava` and `drop`, below), `until` or `signal` ends it. For each block it finds the nearest
	 * one in sight (`around` in any direction, else in view by `visibleSurfaces`, or the crosshair's), turns to it, walks toward it until the crosshair is on it within reach, equips the best tool it holds for it, mines it and walks onto the drop to pick it up.
	 * A block it cannot reach (the walk is blocked even with a jump, its distance stops shrinking, or the `water`, `lava` or `drop` guard ends the walk to it) is skipped and the next one tried; with none in view it turns once round. Leaves that stand on the line to the block (any `*_leaves`, and no other block) are broken first, each with the crosshair on it. It never digs through anything else, bridges or finds a path.
	 * `after` says how many blocks it got (by inventory gain), what the inventory gained, how many blocks it tried and which it skipped and why, how many leaves it broke, and `endedBy`: `done` at `count`, `no-target` with none left to reach.
	 */
	gather(id: string, options?: GatherOptions): Promise<BotOutcome<StepResult<GatherAfter>>>;
	/**
	 * Whispers `text` to the player `name` with the game's own command, `/msg NAME TEXT`, which any player may use. The whisper is sent when the client takes it; whether `name` is on the server is for the server to say, as a chat message back.
	 * `text` is blank-free and, with the command, at most 256 characters. A whisper to you arrives as a `whisper` event.
	 */
	msg(name: string, text: string): Promise<BotOutcome<Applied>>;
	/** The slots holding `name`: of the open menu, or with none open of the player's own inventory. */
	findSlots(name: string): Promise<BotOutcome<Slot[]>>;
	/** Moves `count` (all by default) of the stack in `from` to `to` on the open menu with clicks: a whole stack is picked up and placed (swapping with another item, any rest going back), part of one is split off with right clicks. */
	moveItem(args: { from: SlotPlace; to: SlotPlace; count?: number } & StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/** Shift-clicks `slot` on the open menu: its stack moves across, as the game moves it. */
	quickMove(slot: SlotPlace, options?: StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
	/**
	 * Lays `grid` into the crafting grid, `count` (1 by default) of each name per cell, takes the result with a shift-click and reports the change. A pattern of up to 2x2
	 * uses the inventory's grid, opened and closed for it from the game screen; a 3x3 one needs an open crafting table. No recipe is known: a grid that makes nothing ends `no-result`.
	 */
	craft(args: { grid: CraftGrid; count?: number } & StepControl): Promise<BotOutcome<StepResult<ClickAfter>>>;
};
