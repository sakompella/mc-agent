import { Result } from "better-result";
import { BridgePort, type BridgePortOptions } from "./bridge/bridge-port.ts";
import { EventStream } from "./events.ts";
import type { Clock } from "./bridge/clock.ts";
import type { AcceptedAction, ActionOutcome, CancelReason, EventBody, MotorIntent, Rejection } from "./bridge/domain.ts";
import { degrees, slotOf } from "./bridge/domain.ts";
import {
	type ActionId,
	type BridgeInstant,
	bridgeInstant,
	chatSendId,
	type CommandId,
	type ControlFence,
	type ControlSessionId,
	commandId,
	instant,
	mintId,
	type ObservationId,
	observationId,
	sessionId,
} from "./bridge/ids.ts";
import { InputController } from "./bridge/input-controller.ts";
import type { BridgeFrame, BridgeFrameRef, BridgeKey, GamePort, InputStatus, PortError } from "./bridge/port.ts";
import type * as sdk from "../../mcsdk/src/public.ts";
import type { GameEvent } from "../../mcsdk/src/public-events.ts";
import type { ActionOutcome as Outcome, SettledOutcome } from "./protocol.ts";
import { present } from "../../mcsdk/src/present.ts";
import { fairState, stateText } from "../../mcsdk/src/state.ts";
import { shownHotbar, shownHud } from "./bridge/screen.ts";
import type { Entities } from "./bridge/entities.ts";

export const programmingBridgePort = (options: Omit<BridgePortOptions, "frameSize">): BridgePort => new BridgePort({ ...options, frameSize: "source" });

const err = (error: sdk.PlumbingError): Outcome => ({ ok: false, error });

const applied = (command: CommandId, appliedAt: number, more: Pick<sdk.Applied, "ended" | "turn"> = {}): Outcome => ({ ok: true, value: { command, appliedAt, ...more } });

const unknown = (command: CommandId): Outcome => err({ kind: "ApplicationUnknown", phase: "application", command });

/** The input controller's refusals as the SDK's plumbing errors. */
const REJECTED: Record<Rejection, sdk.PlumbingError> = {
	"stale-fence": { kind: "StaleCommand", phase: "ownership" },
	"wrong-screen": { kind: "StaleScreen", phase: "application" },
	"screen-not-clickable": { kind: "ScreenNotClickable", phase: "application" },
	expired: { kind: "Busy", phase: "dispatch", reason: "expired" },
	unsupported: { kind: "Busy", phase: "dispatch", reason: "unsupported" },
	"unknown-input": { kind: "BadArgument", phase: "validation", field: "input", message: "the client's mod is older than this broker and does not know the input" },
	"stale-frame": { kind: "ClientGone", phase: "dispatch" },
	capability: { kind: "ClientGone", phase: "dispatch" },
	"clock-uncertain": { kind: "ClientGone", phase: "dispatch" },
};

/** Why the broker ends an execution's input: its own `stop`, another execution taking control, or the execution ending or losing its connection. */
export type StopWhy = "stop" | "preempted" | "ended";

const CANCEL_REASON: Record<StopWhy, CancelReason> = { stop: "request", preempted: "operator-stop", ended: "safety" };

/** What became of an input once it ended. A hold whose application was never seen is unknown, never applied. */
const resultOf = (outcome: ActionOutcome, seen: { command: CommandId; appliedAt: BridgeInstant | null }): Outcome => {
	const ended = (how: NonNullable<sdk.Applied["ended"]>): Outcome => (seen.appliedAt === null ? unknown(seen.command) : applied(seen.command, seen.appliedAt, { ended: how }));

	switch (outcome.kind) {
		case "rejected":
			return err(REJECTED[outcome.reason]);
		case "application-unknown":
			return unknown(outcome.command ?? seen.command);
		case "cancelled":
			if (outcome.reason === "request") return ended("stopped");

			return err({ kind: "Cancelled", phase: "ownership", reason: outcome.reason === "operator-stop" ? "preempted" : "control-lost" });
		case "superseded":
			return ended("replaced");
		case "expired":
			return ended("duration");
	}
};

const keysOf = (args: sdk.MoveArgs): BridgeKey[] => [
	...(args.forward === 1 ? (["forward"] as const) : args.forward === -1 ? (["back"] as const) : []),
	...(args.strafe === 1 ? (["right"] as const) : args.strafe === -1 ? (["left"] as const) : []),
	...(args.gait === "sprint" ? (["sprint"] as const) : args.gait === "sneak" ? (["sneak"] as const) : []),
	...(args.jump === true ? (["jump"] as const) : []),
];

/** A move whose feet ended less than this many blocks away horizontally did not move the player; `moved` is in tenths, so it is a move that reports no horizontal displacement. */
const BLOCKED_BELOW_BLOCKS = 0.1;

const WALKING_KEYS: readonly BridgeKey[] = ["forward", "back", "left", "right"];

/** `yaw` turned by whole turns into -180 up to but not including 180, the range of `Observation.camera`. */
const wrapYaw = (yaw: number): number => ((((yaw + 180) % 360) + 360) % 360) - 180;

/** The message of an aim that the client's mod does not know. */
const AIM_TOO_NEW = "the client's mod predates aim (broker protocol 8) and cannot point the camera at an absolute direction; look still turns it by relative degrees";

/** How long a one-shot input (a look, an aim, a tap, a click) may wait to be applied. */
export const ONE_SHOT_MS = 1000;

/** How long `stop` waits to see the release applied. */
const RELEASE_WAIT_MS = 1000;

/** How long a hold's measurement waits for the bridge to report how far it moved the player: the bridge releases the keys at its own tick, a little after the hold resolves, and measures on until the player is at rest, at most one second. */
const MOVED_WAIT_MS = 1500;

/**
 * How long before its keys are due up a hold that runs its course resolves: time for a hold sent on that answer to reach the client, which applies it
 * before it releases the keys at the same tick, so they stay down between the two.
 */
const HANDOVER_MS = 50;

/**
 * How long `latency` waits for the bridge to name the first frame after an input, which it captures a frame or so after applying it,
 * and `observe` for the bridge to serve that frame, which it does once it has read it back.
 */
const FIRST_FRAME_WAIT_MS = 500;

/** What `look` answers when the client is there and its frame encoders are all taken. */
export const ENCODER_BUSY = "encoder-busy";

/** The size of an observation's frame when the bridge reports none beside it (an older mod): the default game window's. */
const DEFAULT_FRAME_SIZE = { width: 854, height: 480 } as const;

/** The entities read, with a dropped item's name only when the run has the `itemNames` read. */
const namedEntities = (entities: Entities | null, withItems: boolean): readonly sdk.SeenEntity[] | undefined => {
	if (entities === null) return undefined;

	return withItems ? entities : entities.map((entity) => present({ kind: entity.kind, box: entity.box, blocks: entity.blocks, name: entity.name }));
};

/** How many inputs' send times the game keeps for `latency`. */
const KEPT_SENDS = 256;

/**
 * When one input went through each stage, in milliseconds since the epoch on the broker's clock: sent to the bridge, taken by it, applied at
 * a client tick, and shown first by the frame `firstFrame` (its observation name and capture time), with the client's pace at the time.
 * A stage the bridge did not report is null.
 */
export type ActionLatency = {
	bridgeSentAt: number;
	modReceivedAt: number | null;
	appliedAt: number | null;
	firstFrame: { frame: string; at: number } | null;
	fps: number | null;
	tickIntervalMs: number | null;
};

type Waiting = { slot: "hold" | "pulse"; walks: boolean; command: CommandId; appliedAt: BridgeInstant | null; settle: (outcome: Outcome) => void };

/**
 * The game as the broker drives it: one bridge port and the input controller, which owns the leases, fences and command ids.
 * Every input of every execution goes through here, so there is one sender. A hold is renewed here, never by the program.
 */
export class Game {
	readonly events: EventStream;
	private readonly input: InputController;
	private latest: BridgeFrameRef | null = null;
	private actions = 0;
	private readonly waiting = new Map<ActionId, Waiting>();
	/** The frame each running action was chosen on, under the observation id the action is based on: the bridge submits it with that frame's screen. */
	private readonly basis = new Map<ObservationId, BridgeFrameRef>();
	/** When each applied input's command went to the bridge, on the game's clock, until `latency` reads it. */
	private readonly sentAt = new Map<CommandId, number>();
	/** The latest input the client applied and, once the bridge names it, the first frame captured after it, which `observe` waits for. */
	private lastApplied: { command: CommandId; shownBy: BridgeFrameRef | null } | null = null;
	/** The bridge's clock once it had measured the latest ended hold, release and slide included: `observe` waits for a frame captured after it. */
	private settledAt: BridgeInstant | null = null;
	/** The bridge's deadline of the latest hold that resolved by running its course, until a newer hold runs or a frame shows its release, which `observe` waits for. */
	private releasing: BridgeInstant | null = null;
	/** When the hold that resolved before its keys were due up is due to end, on the game's clock: a hold sent before then starts its duration there, so a chain of holds lasts as long as their durations add up to. */
	private handover: number | null = null;
	/** How far each hold that resolved moved the player, once the bridge reports it, by the command the bridge measures it under. */
	private readonly settles = new Map<CommandId, Promise<SettledOutcome>>();

	/** `journal` hears each event as the journal takes it. Without `frames` an observation carries no image of the frame (`png` is null). */
	constructor(
		private readonly port: GamePort,
		private readonly clock: Clock,
		journal?: (event: GameEvent) => void,
		readonly frames = true,
	) {
		this.events = new EventStream(port, journal);
		this.input = new InputController({ port, clock, session: sessionId("broker"), emit: (body) => this.onEvent(body), frameRefOf: (id) => this.basis.get(id) ?? null });
	}

	async close(): Promise<void> {
		await this.port.close?.();
	}

	/** The bridge's control session the game took at `start`; null before. */
	get controlSession(): ControlSessionId | null {
		return this.input.inspect().session;
	}

	/** Takes the bridge's control session, which fences every earlier one and releases whatever it held. */
	async start(): Promise<Result<void, PortError>> {
		return (await this.input.start()).map(() => undefined);
	}

	/** Takes the bridge's control session again after `lost` was lost, unless another sender holds the bridge now (`foreign`). */
	retake(lost: ControlSessionId): Promise<Result<"taken" | "foreign", PortError>> {
		return this.input.retake(lost);
	}

	private async onEvent(body: EventBody): Promise<void> {
		const entry = this.waiting.get(body.action);

		if (entry === undefined) return;
		const { state } = body;

		if (state.kind === "admitted") entry.command = state.command;

		if (state.kind === "running") {
			entry.command = state.command;
			entry.appliedAt = state.appliedAt;
			this.lastApplied = { command: state.command, shownBy: null };
			this.sentAt.set(state.command, state.sentAt);

			if (this.sentAt.size > KEPT_SENDS) this.sentAt.delete(this.sentAt.keys().next().value ?? state.command);

			if (entry.slot === "pulse") this.finish(body.action, applied(state.command, state.appliedAt, state.turn === null ? {} : { turn: state.turn }));
			else {
				this.releasing = null;
				const { command, appliedAt, action } = state;
				void this.clock.sleep(action.validUntil - HANDOVER_MS - this.clock.now()).then(() => this.answerHold(body.action, applied(command, appliedAt, { ended: "duration" }), action.validUntil));
			}
		}

		if (state.kind === "terminal") {
			const outcome = resultOf(state.outcome, entry);

			if (entry.slot === "hold") this.answerHold(body.action, outcome, null);
			else this.finish(body.action, outcome);
		}
	}

	/** `local` on the bridge's clock, moved earlier by the clock error as the input controller sends a deadline; null before the clocks were compared. */
	private deadlineOf(local: number): BridgeInstant | null {
		const sync = this.input.inspect().clock;

		return sync === null ? null : bridgeInstant(local + sync.offsetMs - sync.uncertaintyMs);
	}

	/** Answers a hold once, before its keys are due up at `dueAt` or when it ended otherwise (`dueAt` null), and starts measuring how far it moved the player. */
	private answerHold(action: ActionId, outcome: Outcome, dueAt: number | null): void {
		const entry = this.waiting.get(action);

		if (entry === undefined) return;

		if (outcome.ok) {
			this.settles.set(entry.command, this.measure(entry.command, entry.walks && outcome.value.ended === "duration"));

			if (this.settles.size > KEPT_SENDS) this.settles.delete(this.settles.keys().next().value ?? entry.command);
			this.releasing = dueAt === null ? null : this.deadlineOf(dueAt);
			this.handover = dueAt;
		}

		this.finish(action, outcome);
	}

	/** How far the hold measured under `command` moved the player, once the bridge reports it, or without when it does not in time, and, when `judgesBlocked`, whether that moved it at all. */
	private async measure(command: CommandId, judgesBlocked: boolean): Promise<SettledOutcome> {
		const session = this.input.inspect().session;
		const until = this.clock.now() + MOVED_WAIT_MS;

		while (session !== null && this.clock.now() < until) {
			const status = await this.port.status(session);
			const moved = status.isOk() ? status.value.commands.find((c) => c.commandId === command)?.moved : undefined;

			if (moved !== undefined) {
				const now = await this.port.time();

				if (now.isOk()) this.settledAt = now.value;

				const blocked = judgesBlocked ? { blocked: Math.hypot(moved.dx, moved.dz) < BLOCKED_BELOW_BLOCKS } : {};

				return { ok: true, value: { moved, ...blocked } };
			}

			await this.clock.sleep(25);
		}

		return { ok: true, value: {} };
	}

	/** How far the hold that resolved as `command` moved the player, once it is at rest; a command no recent hold resolved as is a bad argument. */
	settled(command: sdk.CommandId): Promise<SettledOutcome> {
		return (
			this.settles.get(commandId(command)) ??
			Promise.resolve({ ok: false, error: { kind: "BadArgument", phase: "validation", field: "command", message: "no recent move or held button resolved as this command" } })
		);
	}

	private finish(action: ActionId, outcome: Outcome): void {
		this.waiting.get(action)?.settle(outcome);
		this.forget(action);
	}

	private forget(action: ActionId): void {
		this.waiting.delete(action);
		this.basis.delete(observationId(action));
	}

	/** `at` on the bridge's clock as milliseconds since the epoch on the broker's, or null before the clocks were compared. */
	fromBridge(at: number): number | null {
		const sync = this.input.inspect().clock;

		return sync === null ? null : this.toEpoch(at - sync.offsetMs);
	}

	private toEpoch(local: number): number {
		return Date.now() - this.clock.now() + local;
	}

	/**
	 * How an applied input's command went through the bridge, once the bridge names the first frame after it or `FIRST_FRAME_WAIT_MS` passed;
	 * null for an input that never reached the bridge, such as chat. Read once per command.
	 */
	async latency(command: CommandId): Promise<ActionLatency | null> {
		const sentAt = this.sentAt.get(command);

		if (sentAt === undefined || this.input.inspect().session === null) return null;
		this.sentAt.delete(command);
		const read = await this.statusShowing(command, this.clock.now() + FIRST_FRAME_WAIT_MS);
		const status = read?.commands.find((c) => c.commandId === command);
		const stamp = (at: BridgeInstant | undefined) => (at === undefined ? null : this.fromBridge(at));
		const shown = status?.firstFrame;
		const shownAt = shown === undefined ? null : stamp(shown.at);

		return {
			bridgeSentAt: this.toEpoch(sentAt),
			modReceivedAt: stamp(status?.receivedAt),
			appliedAt: stamp(status?.appliedAt),
			firstFrame: shown === undefined || shownAt === null || read === null ? null : { frame: `${read.boot}:${shown.seq}`, at: shownAt },
			fps: read?.pace?.fps ?? null,
			tickIntervalMs: read?.pace?.tickIntervalMs ?? null,
		};
	}

	/**
	 * The bridge's status once it names the first frame captured after `command`, or the last status it gave by `until`;
	 * null without a control session or when it never answered.
	 */
	private async statusShowing(command: CommandId, until: number): Promise<InputStatus | null> {
		const session = this.input.inspect().session;

		if (session === null) return null;
		let read: InputStatus | null = null;

		for (;;) {
			const answered = await this.port.status(session);

			if (answered.isOk()) read = answered.value;

			if (read?.commands.some((c) => c.commandId === command && c.firstFrame !== undefined) === true || this.clock.now() >= until) return read;
			await this.clock.sleep(25);
		}
	}

	/** The first frame captured after the latest input the client applied, once the bridge names it by `until`; null when there is none. */
	private async shownByLatest(until: number): Promise<BridgeFrameRef | null> {
		const latest = this.lastApplied;

		if (latest === null) return null;

		if (latest.shownBy !== null) return latest.shownBy;
		const read = await this.statusShowing(latest.command, until);
		const seq = read?.commands.find((c) => c.commandId === latest.command)?.firstFrame?.seq;

		if (read === null || seq === undefined) return null;
		latest.shownBy = { boot: read.boot, seq };

		return latest.shownBy;
	}

	/** The newest frame without its image, which later input is sent as chosen on unless it names its own, or null when the client has no frame or does not answer. */
	async newestFrame(): Promise<BridgeFrame | null> {
		const frame = await this.frameOrBusy(false);

		return frame === ENCODER_BUSY ? null : frame;
	}

	/** `newestFrame`, with its image when `pixels` asks for it, or `ENCODER_BUSY` when the client answered but its frame encoders stayed taken for the port's whole wait. */
	private async frameOrBusy(pixels: boolean): Promise<BridgeFrame | typeof ENCODER_BUSY | null> {
		const frame = await this.port.newestFrame(pixels);

		if (frame.isErr()) return frame.error.encoderBusy === true ? ENCODER_BUSY : null;

		if (frame.value === null) return null;
		this.latest = frame.value.ref;

		return frame.value;
	}

	/** When the client released the keys of the hold that resolved before they were due up, once it did by `until`; null when it did not or no hold waits on its release. */
	private async releasedBy(until: number): Promise<BridgeInstant | null> {
		const session = this.input.inspect().session;

		while (this.releasing !== null && session !== null) {
			const status = await this.port.status(session);

			if (status.isOk() && status.value.held.length === 0 && status.value.releasedAt !== null) {
				this.releasing = null;

				return status.value.releasedAt;
			}

			if (this.clock.now() >= until) return null;
			await this.clock.sleep(25);
		}

		return null;
	}

	/**
	 * The newest frame and the screen the client showed with it, or null when the client has no frame or does not answer. The frame shows every input
	 * the client applied before the call, the release of the keys of a hold that resolved, and, once a hold's measurement ended, where it left the player:
	 * until the bridge serves the first frame captured after all of these, the call waits, up to `FIRST_FRAME_WAIT_MS`.
	 */
	async observe(reads: readonly sdk.HelperRead[] = []): Promise<sdk.Observation | null> {
		const observation = await this.observeOrBusy(reads);

		return observation === ENCODER_BUSY ? null : observation;
	}

	/** `observe`, but `ENCODER_BUSY` where the client is there and its frame encoders stayed taken for the whole wait, which is not a client that is gone. */
	async observeOrBusy(reads: readonly sdk.HelperRead[] = []): Promise<sdk.Observation | typeof ENCODER_BUSY | null> {
		const until = this.clock.now() + FIRST_FRAME_WAIT_MS;
		const shownBy = await this.shownByLatest(until);
		const releasedAt = await this.releasedBy(until);
		const settledAt = this.settledAt;
		const after = Math.max(releasedAt ?? Number.NEGATIVE_INFINITY, settledAt ?? Number.NEGATIVE_INFINITY);
		const stale = (f: BridgeFrame): boolean => (shownBy !== null && f.ref.boot === shownBy.boot && f.ref.seq < shownBy.seq) || Date.parse(f.capturedAtUtc) < after;
		let frame = await this.frameOrBusy(this.frames);

		while (frame !== null && frame !== ENCODER_BUSY && stale(frame) && this.clock.now() < until) {
			await this.clock.sleep(25);
			frame = await this.frameOrBusy(this.frames);
		}

		if (frame === ENCODER_BUSY) return ENCODER_BUSY;

		const first = frame;

		if (
			first !== null &&
			first.screen?.kind === "game" &&
			reads.some((read) => read !== "itemNames" && read !== "subtitles" && read !== "coordinates" && first[read] === null) &&
			this.port.warmReads !== undefined
		) {
			await this.port.warmReads();
			const warmed = await this.frameOrBusy(this.frames);
			frame = warmed === ENCODER_BUSY ? first : (warmed ?? first);
		}

		if (frame === null) return null;
		const { ref, screenId, png, size, capturedAtUtc, screen, camera, inBlock } = frame;

		const observation: sdk.Observation = present({
			frame: `${ref.boot}:${ref.seq}`,
			...(size ?? DEFAULT_FRAME_SIZE),
			png: this.frames && png !== null ? Buffer.from(png).toString("base64") : undefined,
			capturedAt: capturedAtUtc,
			screen: screen === null ? undefined : present({ id: screenId ?? undefined, kind: screen.kind, title: screen.title ?? undefined }),
			hud: shownHud(screen?.hud ?? null),
			hotbar: shownHotbar(screen?.hotbar ?? null),
			slots: (screen?.slots ?? []).flatMap(({ place, item, count }) =>
				place === null ? [] : [present({ group: place.group, index: place.index, item: item === null ? undefined : { name: item, count } })],
			),
			carried: screen === null || screen.carried === null ? undefined : { name: screen.carried.item, count: screen.carried.count },
			camera: camera ?? undefined,
			inBlock: inBlock ?? undefined,
			coordinates: reads.includes("coordinates") ? (frame.coordinates ?? undefined) : undefined,
			effects: screen?.effects ?? undefined,
			inventory: screen?.inventory ?? undefined,
			sky: screen?.sky ?? undefined,
			weather: screen?.weather ?? undefined,
			heightGrid: reads.includes("heightGrid") ? (frame.heightGrid ?? undefined) : undefined,
			crosshair: reads.includes("crosshair") ? (frame.crosshair ?? undefined) : undefined,
			entities: reads.includes("entities") ? namedEntities(frame.entities, reads.includes("itemNames")) : undefined,
			visibleSurfaces: reads.includes("visibleSurfaces") ? (frame.visibleSurfaces ?? undefined) : undefined,
			around: reads.includes("around") ? (frame.around ?? undefined) : undefined,
			screenCues: reads.includes("screenCues") ? (frame.screenCues ?? undefined) : undefined,
			subtitles: reads.includes("subtitles") ? (this.events.subtitles ?? undefined) : undefined,
		});

		return observation;
	}

	/** What the newest frame shows a player, with `reads` and the newest chat lines (`fairState`), and its text; null when the client has no frame or does not answer. */
	async state(reads: readonly sdk.HelperRead[]): Promise<sdk.StateDump | null> {
		const dump = await this.stateOrBusy(reads);

		return dump === ENCODER_BUSY ? null : dump;
	}

	/** `state`, but `ENCODER_BUSY` where `observeOrBusy` is. */
	async stateOrBusy(reads: readonly sdk.HelperRead[]): Promise<sdk.StateDump | typeof ENCODER_BUSY | null> {
		const observation = await this.observeOrBusy(reads);

		if (observation === null || observation === ENCODER_BUSY) return observation;
		const { events } = await this.events.read(0, 0);
		const chat = events.flatMap((event): sdk.ChatLine[] => (event.kind === "chat" ? [{ sender: event.sender, text: event.text }] : event.kind === "server" ? [{ text: event.text }] : []));
		const state = fairState(observation, chat);

		return { state, text: stateText(state) };
	}

	/**
	 * Runs one input under `fence`, as chosen on `chosenOn` or else the newest frame, and resolves with what became of it: a hold when it ends,
	 * a one-shot input when the client applied it.
	 */
	async send(prefix: string, fence: ControlFence, intent: MotorIntent, ms: number, chosenOn?: BridgeFrameRef): Promise<Outcome> {
		const frame = chosenOn ?? this.latest ?? (await this.newestFrame())?.ref;
		const id = mintId<"Action">(`${prefix}.a`, ++this.actions);
		const basedOn = observationId(id);

		if (frame !== undefined) this.basis.set(basedOn, frame);
		const now = this.clock.now();
		const from = slotOf(intent) === "hold" ? Math.max(now, this.handover ?? now) : now;

		if (slotOf(intent) === "hold") this.handover = null;
		const action: AcceptedAction = { id, fence, basedOn, validUntil: instant(from + ms), intent };
		const walks = intent.kind === "keys" && intent.keys.some((key) => WALKING_KEYS.includes(key));
		const done = new Promise<Outcome>((settle) => this.waiting.set(id, { slot: slotOf(intent), walks, command: commandId(`${id}.1`), appliedAt: null, settle }));

		await this.input.replace(action);

		return done;
	}

	async move(prefix: string, fence: ControlFence, args: sdk.MoveArgs): Promise<Outcome> {
		if (args.gait === "sprint" && args.forward !== 1) return err({ kind: "BadArgument", phase: "validation", field: "gait", message: "sprint needs forward 1" });

		return this.send(prefix, fence, { kind: "keys", keys: keysOf(args) }, args.durationMs);
	}

	async look(prefix: string, fence: ControlFence, args: sdk.LookArgs): Promise<Outcome> {
		return this.send(prefix, fence, { kind: "look", yaw: degrees(args.yaw), pitch: degrees(args.pitch) }, ONE_SHOT_MS);
	}

	async aim(prefix: string, fence: ControlFence, args: sdk.AimArgs): Promise<Outcome> {
		const outcome = await this.send(prefix, fence, { kind: "aim", yaw: degrees(wrapYaw(args.yaw)), pitch: degrees(args.pitch) }, ONE_SHOT_MS);

		return !outcome.ok && outcome.error.kind === "BadArgument" ? err({ ...outcome.error, message: AIM_TOO_NEW }) : outcome;
	}

	async say(id: string, text: string): Promise<Outcome> {
		const sent = await this.port.sendChat(chatSendId(id), text);

		return sent.isOk() ? applied(commandId(id), this.clock.now()) : unknown(commandId(id));
	}

	/**
	 * Ends every input older than `fence` and revokes the bridge's generation, so input in flight is refused, then waits to see the release applied.
	 * The inputs that end resolve with how they ended: a `stop` of the program's own ends them as stopped, the others as cancelled.
	 */
	async stop(fence: ControlFence, why: StopWhy): Promise<Outcome> {
		const receipt = await this.input.stop(fence, CANCEL_REASON[why]);
		const session = this.input.inspect().session;

		if (receipt === null || session === null) return err({ kind: "ClientGone", phase: "dispatch" });
		const command = commandId(`stop.g${receipt.generation}`);
		const until = this.clock.now() + RELEASE_WAIT_MS;

		while (this.clock.now() < until) {
			const status = await this.port.status(session);

			if (status.isOk() && status.value.releasedAt !== null && status.value.releasedAt >= receipt.installedAt) return applied(command, status.value.releasedAt);
			await this.clock.sleep(25);
		}

		return unknown(command);
	}
}
