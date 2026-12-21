import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { type ChatRead, parseChatRead, parseChatSent } from "./chat.ts";
import { Value } from "typebox/value";
import { systemClock, type Clock } from "./clock.ts";
import type { ClickTarget, MotorCapability, TapKey } from "./domain.ts";
import { type BootId, bootId, bridgeInstant, type ChatSendId, type ControlSessionId, type SessionId } from "./ids.ts";
import {
	type AdmissionReceipt,
	type BridgeCapabilities,
	type BridgeFrame,
	type BridgeFrameRef,
	type BridgeScreen,
	type BridgeInput,
	type BridgeKey,
	type ControlSession,
	type ControlLoss,
	type GamePort,
	type InputStatus,
	PortError,
	type PortResult,
	type StopReceipt,
	type SubmitCommand,
} from "./port.ts";
import { parseSubtitleRead, type SubtitleRead } from "./subtitles.ts";
import { parseGameEventRead, type GameEventRead } from "./game-events.ts";
import { ModControl } from "./mod-control.ts";
import { controlRequest } from "./control-wire.ts";
import { CONTROL_LEASE_MS, LeaseKeeper, type RenewalEvent } from "./lease.ts";
import { threadLease } from "./lease-thread.ts";
import { parseModScreen } from "./mod-screen.ts";
import { type Answer, jsonOf } from "./bridge-answer.ts";
import { frameHeadersOf } from "./frame-headers.ts";
import { type FrameReadOptions, FrameReads } from "./frame-reads.ts";

/** How many screen numbers the bridge port keeps, and the frame hub as many frames' names, so a slow GUI answer still finds its frame's. */
const REF_MEMORY = 512;

/** The body of `POST /input` (mod/README.md). Every hold carries `hold_ms`, so the mod lets go by itself even if this process dies. */
export type InputBody = {
	hold?: BridgeKey[];
	hold_ms?: number;
	release?: BridgeKey[];
	tap?: string[];
	release_all?: boolean;
	measure?: boolean;
	look?: { yaw_deg: number; pitch_deg: number };
	/** The absolute direction to point the camera at, in place of `look`. */
	aim?: { yaw_deg: number; pitch_deg: number };
	/** A point of the frame or a visible menu slot, and the private `X-Screen-Id` of the frame it was chosen on. */
	click?: ClickTarget & { button: "left" | "right"; shift: boolean; screen: number };
};

export type BridgePortOptions = FrameReadOptions & {
	onControlLost?: (session: ControlSessionId) => void;
	onRenewal?: (event: RenewalEvent) => void;
	/** How long the mod keeps the control session without a renewal, 1 to 5000 ms; a bridge far from the broker needs more than the default to ride out a slow round trip. */
	controlLeaseMs?: number;
	baseUrl: string;
	token: string;
	clock: Clock;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	/** The most one request may take. Past it the outcome of an input is unknown. */
	timeoutMs?: number;
	/** The most a chat send may take. The mod waits up to 2 s for the client thread to take the message, so the default is longer. */
	sendChatTimeoutMs?: number;
	/** Poll the mod's caption changes (`subtitles`, `/subtitles`), which also has the mod turn the client's subtitle option on while they are polled. Off by default: then `/subtitles` is never requested. */
	subtitles?: boolean;
	/** The zlib level of the frame PNG (`--png-level`). Unset or null: the request names none and the mod uses its default, level 1. */
	pngLevel?: PngLevel | null;
	/** Source resolution, or an explicit output size. Defaults to 640x360. */
	frameSize?: "source" | { width: number; height: number };
};

/** The zlib levels the mod's `/frame` takes. The PNG is lossless at each; only its size and encode time change. */
const PNG_LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

export type PngLevel = (typeof PNG_LEVELS)[number];

/** How long `newestFrame` waits for a frame encoder when the client answers `429 Encoder busy` (another program is reading a frame, or the viewer or recorder is), and how long it waits between asks: the observe's own wait. */
const ENCODER_WAIT_MS = 500;

const ENCODER_RETRY_MS = 25;

/** How many times `newestFrame` reads `/frame` and `/screen` together before it gives up pairing them: each retry follows a screen change. */
const SCREEN_PAIR_TRIES = 5;

/** The longest `hold_ms` the mod accepts. */
const MAX_HOLD_MS = 5000;

/** Every key a hold can name; a hold releases the ones it leaves out. */
const HOLD_KEYS: readonly BridgeKey[] = ["forward", "back", "left", "right", "jump", "sneak", "sprint", "attack", "use"];

const ScreenIdentityBody = Type.Object({ screen_id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) });

const TAP_NAME: Record<TapKey, string> = {
	inventory: "inventory",
	close_screen: "close_screen",
	respawn: "respawn",
	drop: "drop",
	attack: "attack",
	use: "use",
	"hotbar-1": "hotbar_1",
	"hotbar-2": "hotbar_2",
	"hotbar-3": "hotbar_3",
	"hotbar-4": "hotbar_4",
	"hotbar-5": "hotbar_5",
	"hotbar-6": "hotbar_6",
	"hotbar-7": "hotbar_7",
	"hotbar-8": "hotbar_8",
	"hotbar-9": "hotbar_9",
};

/**
 * The bridge transport. The mod's control session owns fencing, receipts, clock and leases; a mod without control routes is refused.
 * Clicks name their source frame's private screen id. Each frame fetch includes enabled helper reads; a 404 on /screen means unknown screen and HUD.
 */
export class BridgePort implements GamePort {
	private hearLoss: (loss: ControlLoss) => void = () => undefined;
	boot: BootId = bootId(`lamo-bridge-${Math.random().toString(16).slice(2, 8)}`);
	private native: ModControl | undefined;
	private probing: PortResult<ModControl> | null = null;
	/** The `X-Screen-Id` of the frames this port served, by frame number, oldest first. A click is sent only for a frame it knows. */
	private readonly screenIds = new Map<number, number>();
	private screenEndpoint: "unknown" | "present" | "absent" = "unknown";
	private readonly reads: FrameReads;
	private readonly send: NonNullable<BridgePortOptions["fetch"]>;
	private readonly timeoutMs: number;
	private readonly auth: Record<string, string>;

	constructor(private readonly options: BridgePortOptions) {
		this.send = options.fetch ?? globalThis.fetch;
		this.timeoutMs = options.timeoutMs ?? 1000;
		this.auth = { Authorization: `Bearer ${options.token}` };
		this.reads = new FrameReads(options, (path) => this.get(path));
	}

	/** The mod's control session, found once by `GET /control/status`. A mod without control routes answers 404 there and is refused. */
	private async control(): PortResult<ModControl> {
		if (this.native !== undefined) return Result.ok(this.native);

		if (this.probing !== null) return this.probing;
		this.probing = (async () => {
			const response = await this.get("/control/status");

			if (response.isErr()) return Result.err(response.error);

			if (response.value.status === 404) return Result.err(new PortError({ message: "the bridge mod has no control routes (/control/status answered 404); update the mod" }));

			if (!response.value.ok) return Result.err(new PortError({ message: "control session probe failed" }));

			const connection = { baseUrl: this.options.baseUrl, token: this.options.token, timeoutMs: this.timeoutMs };
			const request = controlRequest(connection, this.send);
			const leaseMs = this.options.controlLeaseMs ?? CONTROL_LEASE_MS;

			const native = new ModControl(
				request,
				(boot) => {
					this.boot = bootId(boot);
				},
				this.options.clock,
				(session, loss) => {
					this.hearLoss(loss);
					this.options.onControlLost?.(session);
				},
				this.options.onRenewal,
				// A given fetch or clock cannot reach a worker thread, so a port with either keeps its lease on this thread.
				this.options.fetch === undefined && this.options.clock === systemClock
					? threadLease(connection, systemClock, leaseMs)
					: (events) => new LeaseKeeper(request, this.options.clock, events, leaseMs),
			);

			const time = await native.time();

			if (time.isErr()) return Result.err(time.error);
			this.native = native;

			return Result.ok(native);
		})();
		const result = await this.probing;
		this.probing = null;

		return result;
	}

	async close(): Promise<void> {
		await this.native?.close();
	}

	listenControlLoss(hear: (loss: ControlLoss) => void): void {
		this.hearLoss = hear;
	}

	/** The whole answer to `init` at `path`. The timeout covers the body as well as the headers, so an answer it cuts off is an error like one that never came. */
	private fetched(path: string, init: RequestInit, timeoutMs: number): Promise<Result<Answer, PortError>> {
		return Result.tryPromise({
			try: async () => {
				const response = await this.send(`${this.options.baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });

				return { status: response.status, ok: response.ok, headers: response.headers, body: new Uint8Array(await response.arrayBuffer()) };
			},
			catch: (error) => new PortError({ message: `${init.method ?? "GET"} ${path}: ${String(error)}` }),
		});
	}

	private get(path: string): Promise<Result<Answer, PortError>> {
		return this.fetched(path, { headers: this.auth }, this.timeoutMs);
	}

	/** `GET /health` says the mod is up. `ui` covers key taps and clicks; a click is sent only for a frame that came with a screen number. */
	async capabilities(): PortResult<BridgeCapabilities> {
		const control = await this.control();

		if (control.isErr()) return Result.err(control.error);
		const health = await this.get("/health");

		if (health.isErr()) return Result.err(health.error);

		if (!health.value.ok) return Result.err(new PortError({ message: `GET /health answered ${health.value.status}` }));
		await this.probeScreen();
		const capabilities: MotorCapability[] = ["move", "look", "interact", "ui"];

		return Result.ok({ boot: this.boot, capabilities, screenReported: this.screenEndpoint === "present" });
	}

	private async probeScreen(): Promise<void> {
		if (this.screenEndpoint !== "unknown") return;
		const answer = await this.get("/screen");

		if (answer.isErr()) return;

		if (answer.value.status === 404) this.screenEndpoint = "absent";
		else if (answer.value.ok) this.screenEndpoint = "present";
	}

	/**
	 * Start the two-second lease of each read that is switched on before the run's first picture. Retry up to 20 captured frames, 50 ms
	 * apart, until each of them has come.
	 */
	async warmReads(): Promise<void> {
		await this.reads.start();

		for (let attempt = 0; attempt < 20; attempt++) {
			const awaited = this.reads.awaited();

			if (awaited.length === 0) return;
			const frame = await this.newestFrame(false);

			if (frame.isErr()) return;
			const arrived = frame.value;

			if (arrived !== null && awaited.every((name) => arrived[name] !== null)) return;
			await this.options.clock.sleep(50);
		}
	}

	/** The mod's clock. */
	async time(): PortResult<ReturnType<typeof bridgeInstant>> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.time();
	}

	/**
	 * Without `pixels` the mod reads back and encodes no image (`format=none`), and `png` is null. `/frame` and `/screen` are read together and again while
	 * they name different screens, as when a menu opens between the two, up to `SCREEN_PAIR_TRIES` times; a frame still unmatched then carries no screen.
	 */
	async newestFrame(pixels = true): PortResult<BridgeFrame | null> {
		const control = await this.control();

		if (control.isErr()) return Result.err(control.error);

		for (let tries = 1; ; tries++) {
			const screenRead = this.readScreen();
			const answer = await this.frameAnswer(this.framePath(pixels));
			const screenAnswer = await screenRead;

			if (answer.isErr()) return Result.err(answer.error);
			const response = answer.value;

			if (response.status === 429) return Result.err(new PortError({ message: "GET /frame answered 429 Encoder busy", encoderBusy: true }));

			if (response.status === 503) return Result.ok(null);

			if (!response.ok) return Result.err(new PortError({ message: `GET /frame answered ${response.status}` }));
			const frame = frameHeadersOf(response.headers, this.options.coordinates === true);

			if (frame === null) return Result.err(new PortError({ message: "GET /frame came without X-Frame-Id or X-Age-Ms" }));
			const shown = screenAnswer.isOk() ? screenAnswer.value : null;
			const paired = shown === null || shown.screenId === null || frame.screenId === null || shown.screenId === frame.screenId;

			if (!paired && tries < SCREEN_PAIR_TRIES) continue;
			this.noteScreen(frame.seq, frame.screenId);
			const readings = await this.reads.forFrame(frame.seq, frame.size);

			return Result.ok({
				ref: { boot: this.boot, seq: frame.seq },
				screenId: frame.screenId,
				png: pixels ? response.body : null,
				size: frame.size,
				ageMsAtFetch: frame.ageMsAtFetch,
				capturedAtUtc: frame.capturedAtUtc,
				screen: paired ? (shown?.screen ?? null) : null,
				camera: frame.camera,
				inBlock: frame.inBlock,
				coordinates: frame.coordinates,
				...readings,
			});
		}
	}

	/** The `/frame` request: the image format and PNG level, the frame size, and the player's position on a run with `coordinates`. */
	private framePath(pixels: boolean): string {
		const pngLevel = this.options.pngLevel ?? null;
		const format = pixels ? `png${pngLevel === null ? "" : `&level=${pngLevel}`}` : "none";
		const size = this.options.frameSize ?? { width: 640, height: 360 };
		const position = this.options.coordinates === true ? "&position=1" : "";

		return `/frame?format=${format}&${size === "source" ? "size=source" : `width=${size.width}&height=${size.height}`}${position}`;
	}

	/** The answer to `GET path`, asked again while the client answers `429 Encoder busy`, up to `ENCODER_WAIT_MS`. */
	private async frameAnswer(path: string): Promise<Result<Answer, PortError>> {
		const until = this.options.clock.now() + ENCODER_WAIT_MS;
		let answer = await this.get(path);

		while (answer.isOk() && answer.value.status === 429 && this.options.clock.now() < until) {
			await this.options.clock.sleep(ENCODER_RETRY_MS);
			answer = await this.get(path);
		}

		return answer;
	}

	private noteScreen(seq: number, screen: number | null): void {
		if (screen === null) return;
		this.screenIds.delete(seq);
		this.screenIds.set(seq, screen);

		for (const oldest of this.screenIds.keys()) {
			if (this.screenIds.size <= REF_MEMORY) break;
			this.screenIds.delete(oldest);
		}
	}

	async readScreen(): PortResult<BridgeScreen | null> {
		if (this.screenEndpoint === "absent") return Result.ok(null);
		const answer = await this.get("/screen");

		if (answer.isErr()) return Result.err(answer.error);

		if (answer.value.status === 404) {
			this.screenEndpoint = "absent";

			return Result.ok(null);
		}

		if (!answer.value.ok) return Result.err(new PortError({ message: `GET /screen answered ${answer.value.status}` }));

		this.screenEndpoint = "present";
		const body = jsonOf(answer.value);

		if (body.isErr()) return Result.err(new PortError({ message: "GET /screen did not answer JSON" }));
		const screen = parseModScreen(body.value);

		if (screen.isErr()) return Result.err(new PortError({ message: screen.error.message }));
		const id = Value.Check(ScreenIdentityBody, body.value) ? body.value.screen_id : null;

		return Result.ok({ boot: this.boot, screenId: id, screen: screen.value });
	}

	/** A new control session fences every older one and releases whatever the bridge holds. */
	async acquire(_session: SessionId): PortResult<ControlSession> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.acquire();
	}

	async retake(lost: ControlSessionId): PortResult<ControlSession | null> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.retake(lost);
	}

	async submit(command: SubmitCommand, signal?: AbortSignal): PortResult<AdmissionReceipt> {
		const control = await this.control();

		if (control.isErr()) return Result.err(control.error);

		if (command.sourceFrame.boot !== this.boot) return Result.ok({ commandId: command.commandId, boot: this.boot, duplicate: false, result: "rejected", reason: "boot-mismatch" });
		const body = this.bodyOf(command.input, command.deadline - control.value.now(), command.sourceFrame);

		if (body === null) return Result.ok({ commandId: command.commandId, boot: this.boot, duplicate: false, result: "rejected", reason: "unsupported" });

		return control.value.submit(command, body, signal);
	}

	/**
	 * The request for one input, or null when the bridge cannot be asked for it: a click chosen on a frame whose screen number this port has
	 * none for. A hold replaces the held set, so every key it leaves out is released in the same request.
	 */
	private bodyOf(input: BridgeInput, leaseMs: number, sourceFrame: BridgeFrameRef): InputBody | null {
		switch (input.kind) {
			case "hold": {
				const body: InputBody = { release: HOLD_KEYS.filter((key) => !input.keys.includes(key)), hold: [...input.keys], hold_ms: Math.min(MAX_HOLD_MS, Math.max(1, Math.floor(leaseMs))) };

				if (input.measure === true) body.measure = true;

				return body;
			}

			case "release":
				return { release_all: true };
			case "look":
				return { look: { yaw_deg: input.yaw, pitch_deg: input.pitch } };
			case "aim":
				return { aim: { yaw_deg: input.yaw, pitch_deg: input.pitch } };
			case "tap":
				return { tap: [TAP_NAME[input.key]] };
			case "click": {
				const screen = this.screenIds.get(sourceFrame.seq);

				return screen === undefined ? null : { click: { ...input.at, button: input.button, shift: input.modifier === "shift", screen } };
			}
		}
	}

	/** Stops the session: the mod moves the generation, drops older queued input and releases held keys on its next tick. */
	async revoke(session: ControlSessionId, _generation: number): PortResult<StopReceipt> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.revoke(session);
	}

	/** Ends another process's control session `session` if it still holds control, so its keys are released: `not-held` when it ended or a newer session replaced it, which is left alone. */
	async releaseSession(session: ControlSessionId): PortResult<"released" | "not-held"> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.release(session);
	}

	/** The JSON body of `GET path`. */
	private async getJson(path: string): PortResult<JsonValue> {
		const answer = await this.get(path);

		if (answer.isErr()) return Result.err(answer.error);

		if (!answer.value.ok) return Result.err(new PortError({ message: `GET ${path.split("?")[0]} answered ${answer.value.status}` }));

		const body = jsonOf(answer.value);

		return body.isErr() ? Result.err(new PortError({ message: `GET ${path.split("?")[0]} did not answer JSON` })) : Result.ok(body.value);
	}

	async readChat(after: number): PortResult<ChatRead> {
		const body = await this.getJson(`/chat?after=${after}`);

		return body.isErr() ? Result.err(body.error) : parseChatRead(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	async readSubtitles(after: number): PortResult<SubtitleRead | null> {
		if (this.options.subtitles !== true) return Result.ok(null);
		const body = await this.getJson(`/subtitles?after=${after}`);

		return body.isErr() ? Result.err(body.error) : parseSubtitleRead(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	async readGameEvents(after: number): PortResult<GameEventRead> {
		const body = await this.getJson(`/game-events?after=${after}`);

		return body.isErr() ? Result.err(body.error) : parseGameEventRead(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	async sendChat(id: ChatSendId, text: string): PortResult<void> {
		const answer = await this.fetched(
			"/chat",
			{ method: "POST", headers: { ...this.auth, "Content-Type": "application/json" }, body: JSON.stringify({ id, text }) },
			this.options.sendChatTimeoutMs ?? 3000,
		);

		if (answer.isErr()) return Result.err(answer.error);
		const { value: response } = answer;
		const body = jsonOf(response);

		if (!response.ok) return Result.err(new PortError({ message: `POST /chat answered ${response.status}${body.isOk() ? ` ${JSON.stringify(body.value)}` : ""}` }));

		if (body.isErr()) return Result.err(new PortError({ message: "POST /chat did not answer JSON" }));

		return parseChatSent(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	async status(_session: ControlSessionId): PortResult<InputStatus> {
		const control = await this.control();

		return control.isErr() ? Result.err(control.error) : control.value.status();
	}
}
