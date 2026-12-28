import { Result, TaggedError } from "better-result";
import type { ChatRead } from "./chat.ts";
import type { SubtitleRead } from "./subtitles.ts";
import type { GameEventRead } from "./game-events.ts";
import type { ClickTarget, MotorCapability, TapKey } from "./domain.ts";
import type { BootId, BridgeInstant, ChatSendId, CommandId, ControlSessionId, SessionId } from "./ids.ts";
import type { Around, Camera, Coordinates, Displacement, HelperRead, InBlock } from "../../../mcsdk/src/public.ts";
import type { Crosshair } from "./crosshair.ts";
import type { Entities, FrameSize } from "./entities.ts";
import type { HeightGrid } from "./height-grid.ts";
import type { Cues } from "./screen-cues.ts";
import type { Surfaces } from "./surfaces.ts";
import type { ScreenState } from "./screen.ts";

/** The game-facing protocol: `BridgePort` speaks it to the mod, and the test simulator speaks it in memory. */

export type BridgeKey = "forward" | "back" | "left" | "right" | "jump" | "sneak" | "sprint" | "attack" | "use";

/** One bounded input. A `hold` replaces the held state; it is not queued behind earlier holds. A `measure`d hold starts one whose displacement the bridge reports. */
export type BridgeInput =
	| { kind: "hold"; keys: readonly BridgeKey[]; measure?: boolean }
	| { kind: "release" }
	| { kind: "look"; yaw: number; pitch: number; overMs: number }
	| { kind: "aim"; yaw: number; pitch: number }
	| { kind: "tap"; key: TapKey }
	| { kind: "click"; at: ClickTarget; button: "left" | "right"; modifier: "none" | "shift" };

export type BridgeScreen = { boot: BootId; screenId: number | null; screen: ScreenState };

export type BridgeFrameRef = { boot: BootId; seq: number };

/**
 * The mod reports the screen state beside the frame. It is null when the mod does not report one. `camera` is null with no world, and from an
 * older mod; `inBlock` without a player, and from an older mod. `heightGrid`, `crosshair`, `entities`, `visibleSurfaces`, `around` and `screenCues`
 * are the mod's height grid, crosshair target, entities in view, visible block surfaces, what is in sight all around and drawn action cues of the same moment, each only on runs that switch it on; null
 * otherwise, and whenever the mod has none.
 */
export type BridgeFrame = {
	ref: BridgeFrameRef;
	/** The mod's `X-Screen-Id`: it numbers the screen the frame was drawn with and changes whenever another screen opens. Null when the mod sent none. */
	screenId: number | null;
	/** The frame's PNG; null when it was fetched without its pixels. */
	png: Uint8Array | null;
	/** The frame's size in pixels, as the mod reports it beside the frame; null when it does not (an older mod). */
	size: FrameSize | null;
	ageMsAtFetch: number;
	capturedAtUtc: string;
	screen: ScreenState | null;
	camera: Camera | null;
	inBlock: InBlock | null;
	/** The player's feet from the world spawn, from the mod's `X-Position` on a run that asks for it (`coordinates`); null otherwise, with no player, and from an older mod. */
	coordinates: Coordinates | null;
	heightGrid: HeightGrid | null;
	crosshair: Crosshair | null;
	entities: Entities | null;
	visibleSurfaces: Surfaces | null;
	around: Around | null;
	screenCues: Cues | null;
};

/** `screenReported` says whether frames come with the mod's screen state. Without it the screen and the HUD are unknown. */
export type BridgeCapabilities = { boot: BootId; capabilities: readonly MotorCapability[]; screenReported: boolean };

export type ControlSession = { id: ControlSessionId; generation: number; boot: BootId };

/**
 * `unsupported`: the bridge cannot take this input; a click whose frame came with no screen number (an older mod) is one. `unknown-input`: the
 * bridge answered 400 to it, as a mod older than the input does. `stale-screen`: a click's screen was gone when the game's tick reached it, so it did nothing; the bridge says so only afterwards, in `status`. `screen-not-clickable`: the screen is open but takes no click there (only item menus take clicks), reported the same way.
 */
export type SubmitRefusal = "expired" | "stale-generation" | "bad-sequence" | "boot-mismatch" | "queue-full" | "unsupported" | "unknown-input" | "stale-screen" | "screen-not-clickable";

/** The answer to a submit. `admitted` means queued for the next tick, not applied. A repeated command id gets its first receipt back. */
export type AdmissionReceipt = { commandId: CommandId; boot: BootId; duplicate: boolean } & ({ result: "admitted"; admittedAt: BridgeInstant } | { result: "rejected"; reason: SubmitRefusal });

/** `installedAt` is when the fence took hold. The release of held keys is reported by `status`, when the game tick applies it. */
export type StopReceipt = { generation: number; installedAt: BridgeInstant };

/** A turn of the camera in degrees: positive yaw turns right, positive pitch looks down. */
export type Turn = { yaw: number; pitch: number };

/**
 * `reason` is why a `rejected` command was, when the bridge knows. `turn` is the turn an applied look made, which the client's pitch clamp can make smaller than asked.
 * `moved` is how far the player moved over the hold a measured command started and the slide after it, once the player is at rest.
 * `receivedAt` is when the bridge took the command, and `firstFrame` the first frame it captured after applying it.
 */
export type CommandStatus = {
	commandId: CommandId;
	state: "queued" | "applied" | "expired" | "revoked" | "rejected";
	reason?: SubmitRefusal;
	receivedAt?: BridgeInstant;
	appliedAt?: BridgeInstant;
	endedAt?: BridgeInstant;
	turn?: Turn;
	moved?: Displacement;
	firstFrame?: { seq: number; at: BridgeInstant };
};

/** How fast the game client runs: frames per second, and the time between its two latest ticks. */
export type ClientPace = { fps: number; tickIntervalMs: number };

/** `pace` is null when the bridge does not report it. */
export type InputStatus = { boot: BootId; generation: number; commands: readonly CommandStatus[]; held: readonly BridgeKey[]; releasedAt: BridgeInstant | null; pace: ClientPace | null };

/** A failed call. It says nothing about whether the bridge saw the request. `encoderBusy` is set when the client answered `429 Encoder busy` to a frame for as long as the port waited: the client is there, its frame encoders are taken. */
export class PortError extends TaggedError("PortError")<{ message: string; encoderBusy?: true }> {}

export type PortResult<T> = Promise<Result<T, PortError>>;

/** A loss of the native session. Times are on the broker's clock; lease ids never leave the transport. `expiresAt` is null when the lease's keeper failed and its expiry is unknown. */
export type ControlLoss = { session: ControlSessionId; at: number; expiresAt: number | null; reason: string };

export interface GamePort {
	/** Has `hear` told of each loss of the control session `acquire` or `retake` took, once per session. */
	listenControlLoss?(hear: (loss: ControlLoss) => void): void;
	close?(): Promise<void>;
	capabilities(): PortResult<BridgeCapabilities>;
	/** The bridge's clock now, for the clock-offset handshake. */
	time(): PortResult<BridgeInstant>;
	/**
	 * Null while the bridge has no frame yet or is busy. Without `pixels` (on unless false) the frame comes without its image, and with `reads` it carries only those of the
	 * helper reads that are on.
	 */
	newestFrame(pixels?: boolean, reads?: readonly HelperRead[]): PortResult<BridgeFrame | null>;
	/** Starts the lease of each helper read that is on, which lapses when it is not asked for in two seconds, and waits for a frame that has those of `reads`, up to a second. */
	warmReads?(reads?: readonly HelperRead[]): Promise<void>;
	/** Null when the mod does not support screen reports; failures are errors. No frame encoding. */
	readScreen(): PortResult<BridgeScreen | null>;
	acquire(session: SessionId): PortResult<ControlSession>;
	/** Takes a new control session after `lost` was lost, unless another holds the bridge now, which is null: that sender's acquire won and stays its own. */
	retake(lost: ControlSessionId): PortResult<ControlSession | null>;
	/**
	 * Sends one command through the session's one ordered sender, and when a send fails in transit sends it once more, unchanged, before any
	 * later submit. Nothing more is sent once `signal` aborts or the session is lost. An error means the bridge may or may not have it.
	 */
	submit(command: SubmitCommand, signal?: AbortSignal): PortResult<AdmissionReceipt>;
	revoke(session: ControlSessionId, generation: number): PortResult<StopReceipt>;
	status(session: ControlSessionId): PortResult<InputStatus>;
	/** The chat messages the game client received after sequence number `after` of its current boot. A read removes nothing. */
	readChat(after: number): PortResult<ChatRead>;
	/** The changes in the caption rows the game client drew after sequence number `after` of its current boot; null when this run does not have `subtitles` on. A read removes nothing. */
	readSubtitles(after: number): PortResult<SubtitleRead | null>;
	/** The hits the player took, whispers, and the loss and return of the connection, after sequence number `after` of the client's current boot. A read removes nothing. */
	readGameEvents(after: number): PortResult<GameEventRead>;
	/** Says `text` in game chat as the player, once per id within a game boot: a repeated id sends nothing and is answered like the first send. */
	sendChat(id: ChatSendId, text: string): PortResult<void>;
}

export type SubmitCommand = { session: ControlSessionId; generation: number; sequence: number; commandId: CommandId; sourceFrame: BridgeFrameRef; deadline: BridgeInstant; input: BridgeInput };
