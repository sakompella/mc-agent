import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result } from "better-result";
import { type ChatRead, parseChatRead, parseChatSent } from "./chat.ts";
import { Value } from "typebox/value";
import type { Clock } from "./clock.ts";
import type { ClickTarget, MotorCapability, TapKey } from "./domain.ts";
import { type BootId, bootId, bridgeInstant, type ChatSendId, type CommandId, type ControlSessionId, controlSessionId, type SessionId } from "./ids.ts";
import {
	type AdmissionReceipt,
	type BridgeCapabilities,
	type BridgeFrame,
	type BridgeFrameRef,
	type BridgeScreen,
	type BridgeInput,
	type BridgeKey,
	type CommandStatus,
	type ControlSession,
	type GamePortV2,
	type InputStatus,
	PortError,
	type PortResult,
	type StopReceipt,
	type SubmitCommand,
	type SubmitRefusal,
} from "./port.ts";
import { parseCrosshair } from "./crosshair.ts";
import { type FrameSize, parseEntities } from "./entities.ts";
import { type Ahead, DEFAULT_AHEAD, DEFAULT_FROM, type GridFrom, parseHeightGrid } from "./height-grid.ts";
import type { ScreenState } from "./screen.ts";
import { noTrace, serverTiming, type Trace, tenths } from "../models/trace.ts";
import { ModControl } from "./mod-control.ts";
import { parseModScreen } from "./mod-screen.ts";

/** How many screen numbers the bridge port keeps, and the frame hub as many frames' names, so a slow GUI answer still finds its frame's. */
const REF_MEMORY = 512;

/** The body of `POST /input` (mod/README.md). Every hold carries `hold_ms`, so the mod lets go by itself even if this process dies. */
export type InputBody = {
	hold?: BridgeKey[];
	hold_ms?: number;
	release?: BridgeKey[];
	tap?: string[];
	release_all?: boolean;
	look?: { yaw_deg: number; pitch_deg: number };
	/** A point of the frame or a visible menu slot, and the private `X-Screen-Id` of the frame it was chosen on. */
	click?: ClickTarget & { button: "left" | "right"; shift: boolean; screen: number };
};

export type BridgePortOptions = {
	onControlLost?: (session: ControlSessionId) => void;
	baseUrl: string;
	token: string;
	clock: Clock;
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	/** The most one request may take. Past it the outcome of an input is unknown. */
	timeoutMs?: number;
	/** The most a chat send may take. The mod waits up to 2 s for the client thread to take the message, so the default is longer. */
	sendChatTimeoutMs?: number;
	/** Ask the mod for its height grid with every frame (`--height-grid`). Off by default: then `/height-grid` is never requested. */
	heightGrid?: boolean;
	/** With the height grid, also ask for the name of what the rays met in each column (`?names=1`). The run enables names with the grid unless `--no-grid-names` is set. */
	gridNames?: boolean;
	/** With the height grid, ask for this many cells ahead, 5 to 10 (`--grid-ahead`, `&ahead=K`). Unset or 5: the request does not say, and the mod gives 5. */
	gridAhead?: Ahead | null;
	/** First forward rank, 0 for the own column and its neighbours, or 1 by default. */
	gridFrom?: GridFrom;
	/** Told once per read when the mod refuses its request with a 400 (a mod older than the query, say): the read is then not asked again. Default: nobody is told. */
	onRefusedRead?: (refusal: ReadRefusal) => void;
	/** The same for the crosshair target (`--crosshair`, `/crosshair`). */
	crosshair?: boolean;
	/** The same for the entities in view (`--entities`, `/entities`). */
	entities?: boolean;
	/** The zlib level of the frame PNG (`--png-level`). Unset or null: the request names none and the mod uses its default, level 1. */
	pngLevel?: PngLevel | null;
	/** Source resolution, or an explicit output size. Defaults to 640x360. */
	frameSize?: "source" | { width: number; height: number };
	/** Where the timing of every frame fetch and input post goes. Default: nowhere. */
	trace?: Trace;
};

/** The zlib levels the mod's `/frame` takes. The PNG is lossless at each; only its size and encode time change. */
const PNG_LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

export type PngLevel = (typeof PNG_LEVELS)[number];

/** A read the mod answered 400, which the port then stops asking for. [query] is what followed the path. */
export type ReadRefusal = { path: string; query: string; status: number };

/** The mod's reads that come with a frame, each at its own endpoint, each switched on by its own run option. */
const READ_NAMES = ["heightGrid", "crosshair", "entities"] as const;

type ReadName = (typeof READ_NAMES)[number];

const READ_PATH: Record<ReadName, string> = { heightGrid: "/height-grid", crosshair: "/crosshair", entities: "/entities" };

/** The longest `hold_ms` the mod accepts. */
const MAX_HOLD_MS = 5000;

const STATUS_MEMORY = 128;

const ScreenIdentityBody = Type.Object({ screen_id: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) });

/** The `X-Screen-Id` of a frame: a positive integer, or null when the mod sent none (an older mod) or something else. */
const screenIdOf = (header: string | null): number | null => {
	if (header === null) return null;
	const id = Number(header);

	return Number.isSafeInteger(id) && id >= 1 ? id : null;
};

/** The frame's size from its `X-Frame-Width` and `X-Frame-Height`, or null when either is missing or not a positive whole number. */
const frameSizeOf = (headers: Headers): FrameSize | null => {
	const width = Number(headers.get("X-Frame-Width") ?? Number.NaN);
	const height = Number(headers.get("X-Frame-Height") ?? Number.NaN);

	return Number.isSafeInteger(width) && width >= 1 && Number.isSafeInteger(height) && height >= 1 ? { width, height } : null;
};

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

/** The body of the mod's 202 to `POST /input`: the input's number. */
const QueuedBody = Type.Object({ ok: Type.Literal(true), seq: Type.Integer({ minimum: 1 }) });

/**
 * The body of `GET /input`: the number of the newest input the mod's tick took, when (the mod's epoch milliseconds), and the mod's time now.
 * `refused_seqs` lists the recent inputs it took and refused, a click on a screen that was gone; a mod that never refuses has none.
 */
const AppliedBody = Type.Object({
	applied_seq: Type.Integer({ minimum: 0 }),
	applied_at_ms: Type.Number(),
	now_ms: Type.Number(),
	refused_seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
	/** When the mod received the newest applied input; a mod from before the timing traces sends none. */
	received_at_ms: Type.Optional(Type.Number()),
});

/** The number the mod gave an input, from the body of its 202, or null. */
const seqOf = (text: string): number | null => {
	const body = Result.try(() => JSON.parse(text));

	return body.isOk() && Value.Check(QueuedBody, body.value) ? body.value.seq : null;
};

/** Inputs that set a state, so sending one twice is the same as sending it once. A tap or a look sent twice happens twice. */
const idempotent = (input: BridgeInput): boolean => input.kind === "hold" || input.kind === "release";

type Sent = { kind: "queued"; seq: number | null } | { kind: "refused"; reason: SubmitRefusal } | { kind: "unknown"; message: string };

/** An input the mod queued and that no answer of `GET /input` has covered yet. `seq` is the mod's number for it, null if the mod gave none. */
type Queued = { seq: number | null; input: BridgeInput; commandId: CommandId | null; deadline: number };

/** How far the mod's client tick has got, with the time it applied the newest input on this port's clock, and the numbers it refused. */
type Reached = { seq: number; at: number; refused: ReadonlySet<number> };

/**
 * The bridge transport. Mods with control routes own fencing, receipts, clock and leases; older mods use local emulation.
 * Clicks name their source frame's private screen id. Each frame fetch includes enabled helper reads; a 404 on /screen means unknown screen and HUD.
 */
export class BridgePort implements GamePortV2 {
	boot: BootId = bootId(`lamo-bridge-${Math.random().toString(16).slice(2, 8)}`);
	private native: ModControl | null | undefined;
	private probing: Promise<Result<void, PortError>> | null = null;
	private generation = 0;
	private sessionNo = 0;
	private session: ControlSessionId | null = null;
	private lastSequence = 0;
	private readonly receipts = new Map<CommandId, AdmissionReceipt>();
	private readonly statuses = new Map<CommandId, CommandStatus>();
	/** Commands whose send ended without an answer. A tap or look among them is never sent again. */
	private readonly unknown = new Set<CommandId>();
	/** The keys the last queued hold asked for, so the next hold can release the ones it drops. It says what was asked, not what was applied. */
	private requested: readonly BridgeKey[] = [];
	private queue: Queued[] = [];
	/** The `X-Screen-Id` of the frames this port served, by frame number, oldest first. A click is sent only for a frame it knows. */
	private readonly screenIds = new Map<number, number>();
	private appliedHold: { keys: readonly BridgeKey[]; until: number } | null = null;
	private releasedAt: number | null = null;
	private screenEndpoint: "unknown" | "present" | "absent" = "unknown";
	private readonly endpoints: Record<ReadName, "off" | "on" | "absent" | "refused">;
	private readonly send: NonNullable<BridgePortOptions["fetch"]>;
	private readonly timeoutMs: number;
	private readonly auth: Record<string, string>;
	private readonly trace: Trace;
	/** The newest input whose wait for the mod's tick is traced. A restarted mod numbers from 1 again, so any other number is new. */
	private tickTraced = 0;

	constructor(private readonly options: BridgePortOptions) {
		this.send = options.fetch ?? globalThis.fetch;
		this.timeoutMs = options.timeoutMs ?? 1000;
		this.auth = { Authorization: `Bearer ${options.token}` };
		this.trace = options.trace ?? noTrace;
		const switched = (on: boolean | undefined) => (on === true ? "on" : "off");
		this.endpoints = { heightGrid: switched(options.heightGrid), crosshair: switched(options.crosshair), entities: switched(options.entities) };
	}

	private async probeControl(): Promise<Result<void, PortError>> {
		if (this.native !== undefined) return Result.ok(undefined);

		if (this.probing !== null) return this.probing;
		this.probing = (async () => {
			const response = await this.get("/control/status");

			if (response.isErr()) return Result.err(response.error);
			await response.value.arrayBuffer();

			if (response.value.status === 404) {
				this.native = null;

				return Result.ok(undefined);
			}

			if (!response.value.ok) return Result.err(new PortError({ message: "control session probe failed" }));
			this.native = new ModControl(
				(path, body) =>
					body === undefined
						? this.get(path)
						: Result.tryPromise({
								try: () =>
									this.send(`${this.options.baseUrl}${path}`, { method: "POST", headers: { ...this.auth, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(this.timeoutMs) }),
								catch: () => new PortError({ message: `POST ${path} failed` }),
							}),
				(boot) => {
					this.boot = bootId(boot);
				},
				this.options.clock,
				this.options.onControlLost,
			);

			return (await this.native.time()).map(() => undefined);
		})();
		const result = await this.probing;
		this.probing = null;

		return result;
	}

	async close(): Promise<void> {
		await this.native?.close();
	}

	private now = (): number => this.options.clock.now();

	private readonly parseGrid = (raw: JsonValue) => parseHeightGrid(raw, this.options.gridNames === true, this.options.gridAhead ?? DEFAULT_AHEAD, this.options.gridFrom ?? DEFAULT_FROM);

	/** What follows `?frame=N` for a read: the height grid asks for names on a run that wants them, then for more cells ahead than the mod gives unasked. */
	private extraQuery(name: ReadName): string {
		if (name !== "heightGrid") return "";
		const ahead = this.options.gridAhead ?? DEFAULT_AHEAD;

		return `${this.options.gridNames === true ? "&names=1" : ""}${ahead > DEFAULT_AHEAD ? `&ahead=${ahead}` : ""}${this.options.gridFrom === 0 ? "&from=0" : ""}`;
	}

	private get(path: string): Promise<Result<Response, PortError>> {
		return Result.tryPromise({
			try: () => this.send(`${this.options.baseUrl}${path}`, { headers: this.auth, signal: AbortSignal.timeout(this.timeoutMs) }),
			catch: (error) => new PortError({ message: `GET ${path}: ${String(error)}` }),
		});
	}

	/** `GET /health` says the mod is up. `ui` covers key taps and clicks; a click is sent only for a frame that came with a screen number. */
	async capabilities(): PortResult<BridgeCapabilities> {
		const control = await this.probeControl();

		if (control.isErr()) return Result.err(control.error);
		const health = await this.get("/health");

		if (health.isErr()) return Result.err(health.error);

		if (!health.value.ok) return Result.err(new PortError({ message: `GET /health answered ${health.value.status}` }));
		await health.value.arrayBuffer();
		await this.probeScreen();
		const capabilities: MotorCapability[] = ["move", "look", "interact", "ui"];

		return Result.ok({ boot: this.boot, capabilities, screenReported: this.screenEndpoint === "present" });
	}

	private async probeScreen(): Promise<void> {
		if (this.screenEndpoint !== "unknown") return;
		const answer = await this.get("/screen");

		if (answer.isErr()) return;
		await answer.value.arrayBuffer();

		if (answer.value.status === 404) this.screenEndpoint = "absent";
		else if (answer.value.ok) this.screenEndpoint = "present";
	}

	/**
	 * Start the two-second lease of each read that is switched on before the run's first picture. Retry up to 20 captured frames, 50 ms
	 * apart, until each of them has come.
	 */
	async warmReads(): Promise<void> {
		const unused = () => Result.ok(null);
		await Promise.all(READ_NAMES.map((name) => this.read(name, 0, unused)));

		for (let attempt = 0; attempt < 20; attempt++) {
			const awaited = READ_NAMES.filter((name) => this.endpoints[name] === "on");

			if (awaited.length === 0) return;
			const frame = await this.newestFrame();

			if (frame.isErr()) return;
			const arrived = frame.value;

			if (arrived !== null && awaited.every((name) => arrived[name] !== null)) return;
			await this.options.clock.sleep(50);
		}
	}

	/** The mod clock for native sessions; the local clock for legacy emulation. */
	async time(): PortResult<ReturnType<typeof bridgeInstant>> {
		const control = await this.probeControl();

		if (control.isErr()) return Result.err(control.error);

		return this.native ? this.native.time() : Result.ok(bridgeInstant(this.now()));
	}

	async newestFrame(): PortResult<BridgeFrame | null> {
		const control = await this.probeControl();

		if (control.isErr()) return Result.err(control.error);
		const pngLevel = this.options.pngLevel ?? null;
		const level = pngLevel === null ? "" : `&level=${pngLevel}`;
		const { trace } = this;
		const at = trace.now();
		const sinceStart = () => tenths(trace.now() - at);
		const size = this.options.frameSize ?? { width: 640, height: 360 };
		const query = size === "source" ? "size=source" : `width=${size.width}&height=${size.height}`;
		const timed = this.get(`/frame?format=png&${query}${level}`).then((answer) => ({ answer, headersMs: sinceStart() }));
		const [{ answer, headersMs }, screen] = await Promise.all([timed, this.screen()]);
		const span = { span: "frame" as const, at: tenths(at), frame: null, status: null, headers_ms: null, body_ms: null, bytes: 0, age_ms: null, bridge: null, reads_ms: 0 };

		if (answer.isErr()) {
			trace.write({ ...span, ms: sinceStart() });

			return Result.err(answer.error);
		}

		const response = answer.value;
		const answered = { ...span, status: response.status, headers_ms: headersMs, bridge: serverTiming(response.headers.get("Server-Timing")) };

		if (response.status === 429 || response.status === 503) {
			await response.arrayBuffer();
			trace.write({ ...answered, body_ms: sinceStart(), ms: sinceStart() });

			return Result.ok(null);
		}

		if (!response.ok) {
			trace.write({ ...answered, ms: sinceStart() });

			return Result.err(new PortError({ message: `GET /frame answered ${response.status}` }));
		}

		const seq = Number(response.headers.get("X-Frame-Id"));
		const age = Number(response.headers.get("X-Age-Ms"));
		const captured = Number(response.headers.get("X-Captured-At-Ms"));

		if (!Number.isInteger(seq) || !Number.isFinite(age)) {
			trace.write({ ...answered, ms: sinceStart() });

			return Result.err(new PortError({ message: "GET /frame came without X-Frame-Id or X-Age-Ms" }));
		}

		const png = new Uint8Array(await response.arrayBuffer());
		const bodyMs = sinceStart();
		const screenId = screenIdOf(response.headers.get("X-Screen-Id"));
		this.noteScreen(seq, screenId);
		const capturedAtUtc = new Date(Number.isFinite(captured) ? captured : Date.now() - age).toISOString();
		const frameSize = frameSizeOf(response.headers);
		const entitiesRead = frameSize === null ? Promise.resolve(null) : this.read("entities", seq, (raw) => parseEntities(raw, frameSize));
		const [heightGrid, crosshair, entities] = await Promise.all([this.read("heightGrid", seq, this.parseGrid), this.read("crosshair", seq, parseCrosshair), entitiesRead]);
		trace.write({ ...answered, frame: seq, body_ms: bodyMs, bytes: png.byteLength, age_ms: age, reads_ms: tenths(sinceStart() - bodyMs), ms: sinceStart() });

		return Result.ok({ ref: { boot: this.boot, seq }, screenId, png, ageMsAtFetch: age, capturedAtUtc, screen, heightGrid, crosshair, entities });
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

	/**
	 * What the mod answers for the frame `seq` at one of its read endpoints, or null: switched off, a mod without the endpoint (a 404,
	 * after which it is not asked again), none for that frame (503), an answer for another frame, or unreadable. A read is never paired
	 * with a frame it was not computed for.
	 */
	private async read<T>(name: ReadName, seq: number, parse: (raw: JsonValue) => Result<T, unknown>): Promise<T | null> {
		if (this.endpoints[name] !== "on") return null;
		const query = `?frame=${seq}${this.extraQuery(name)}`;
		const answer = await this.get(`${READ_PATH[name]}${query}`);

		if (answer.isErr()) return null;

		if (!answer.value.ok) {
			await answer.value.arrayBuffer();

			if (answer.value.status === 404) this.endpoints[name] = "absent";

			if (answer.value.status === 400) {
				this.endpoints[name] = "refused";
				this.options.onRefusedRead?.({ path: READ_PATH[name], query, status: 400 });
			}

			return null;
		}

		if (answer.value.headers.get("X-Frame-Id") !== String(seq)) {
			await answer.value.arrayBuffer();

			return null;
		}

		// SAFETY: a response body that parses is JSON data; `parse` checks its shape.
		const body = await Result.tryPromise(() => answer.value.json() as Promise<JsonValue>);

		return body.isOk() ? parse(body.value).unwrapOr(null) : null;
	}

	/** The mod's screen state, or null when it serves none, or this one could not be read. */
	private async screen(): Promise<ScreenState | null> {
		const read = await this.readScreen();

		return read.isOk() ? read.value?.screen ?? null : null;
	}

	async readScreen(): PortResult<BridgeScreen | null> {
		if (this.screenEndpoint === "absent") return Result.ok(null);
		const answer = await this.get("/screen");

		if (answer.isErr()) return Result.err(answer.error);

		if (answer.value.status === 404) {
			await answer.value.arrayBuffer();
			this.screenEndpoint = "absent";

			return Result.ok(null);
		}

		if (!answer.value.ok) {
			await answer.value.arrayBuffer();

			return Result.err(new PortError({ message: `GET /screen answered ${answer.value.status}` }));
		}

		this.screenEndpoint = "present";
		// SAFETY: a response body that parses is JSON data; parseModScreen checks its shape.
		const body = await Result.tryPromise(() => answer.value.json() as Promise<JsonValue>);

		if (body.isErr()) return Result.err(new PortError({ message: "GET /screen did not answer JSON" }));
		const screen = parseModScreen(body.value);

		if (screen.isErr()) return Result.err(new PortError({ message: screen.error.message }));
		const id = Value.Check(ScreenIdentityBody, body.value) ? body.value.screen_id : null;

		return Result.ok({ boot: this.boot, screenId: id, screen: screen.value });
	}

	/** A new control session fences every older one and releases whatever the bridge holds. */
	async acquire(_session: SessionId): PortResult<ControlSession> {
		const control = await this.probeControl();

		if (control.isErr()) return Result.err(control.error);

		if (this.native) return this.native.acquire();
		this.generation += 1;
		this.sessionNo += 1;
		this.session = controlSessionId(`control-${this.sessionNo}`);
		this.lastSequence = 0;
		const released = await this.post({ release_all: true }, "release");

		if (released.kind === "unknown") return Result.err(new PortError({ message: `release_all on acquire: ${released.message}` }));

		if (released.kind === "queued") this.noteQueued({ kind: "release" }, released.seq, null, 0);

		return Result.ok({ id: this.session, generation: this.generation, boot: this.boot });
	}

	async submit(command: SubmitCommand): PortResult<AdmissionReceipt> {
		if (this.native) {
			if (command.sourceFrame.boot !== this.boot) return Result.ok({ commandId: command.commandId, boot: this.boot, duplicate: false, result: "rejected", reason: "boot-mismatch" });
			const body = this.bodyOf(command.input, command.deadline - this.native.now(), command.sourceFrame);

			if (body !== null && command.input.kind === "hold") {
				const keys = command.input.keys;
				body.release = (["forward", "back", "left", "right", "jump", "sneak", "sprint", "attack", "use"] satisfies BridgeKey[]).filter((key) => !keys.includes(key));
			}

			if (body === null) return Result.ok({ commandId: command.commandId, boot: this.boot, duplicate: false, result: "rejected", reason: "unsupported" });

			return this.native.submit(command, body);
		}

		const known = this.receipts.get(command.commandId);

		if (known !== undefined) return Result.ok({ ...known, duplicate: true });

		if (this.unknown.has(command.commandId) && !idempotent(command.input)) return Result.err(new PortError({ message: `${command.commandId} was sent once with no answer; it is not sent again, so it cannot happen twice` }));
		const now = this.now();
		const refusal = this.refusalOf(command, now);

		if (refusal !== null) return Result.ok(this.refuse(command.commandId, refusal, now));
		const body = this.bodyOf(command.input, command.deadline - now, command.sourceFrame);

		if (body === null) return Result.ok(this.refuse(command.commandId, "unsupported", now));
		this.lastSequence = command.sequence;
		const sent = await this.post(body, command.input.kind, command.commandId);

		if (sent.kind === "unknown") {
			this.unknown.add(command.commandId);

			return Result.err(new PortError({ message: sent.message }));
		}

		if (sent.kind === "refused") return Result.ok(this.refuse(command.commandId, sent.reason, this.now()));
		this.unknown.delete(command.commandId);
		this.noteQueued(command.input, sent.seq, command.commandId, command.deadline);
		const receipt: AdmissionReceipt = { commandId: command.commandId, boot: this.boot, duplicate: false, result: "admitted", admittedAt: bridgeInstant(this.now()) };
		this.remember(command.commandId, receipt, { commandId: command.commandId, state: "queued" });

		return Result.ok(receipt);
	}

	private refusalOf(command: SubmitCommand, now: number): SubmitRefusal | null {
		if (command.sourceFrame.boot !== this.boot) return "boot-mismatch";

		if (command.session !== this.session || command.generation !== this.generation) return "stale-generation";

		if (command.sequence <= this.lastSequence && !this.unknown.has(command.commandId)) return "bad-sequence";

		if (command.deadline <= now) return "expired";

		return null;
	}

	/**
	 * The request for one input, or null when the bridge cannot be asked for it: a click chosen on a frame whose screen number this port has
	 * none for. A hold replaces the held set, so keys that were held and are not in it are released in the same request.
	 */
	private bodyOf(input: BridgeInput, leaseMs: number, sourceFrame: BridgeFrameRef): InputBody | null {
		switch (input.kind) {
			case "hold": {
				const before = this.requested;

				return { release: before.filter((key) => !input.keys.includes(key)), hold: [...input.keys], hold_ms: Math.min(MAX_HOLD_MS, Math.max(1, Math.floor(leaseMs))) };
			}

			case "release":
				return { release_all: true };
			case "look":
				return { look: { yaw_deg: input.yaw, pitch_deg: input.pitch } };
			case "tap":
				return { tap: [TAP_NAME[input.key]] };
			case "click": {
				const screen = this.screenIds.get(sourceFrame.seq);

				return screen === undefined ? null : { click: { ...input.at, button: input.button, shift: input.modifier === "shift", screen } };
			}
		}
	}

	private noteQueued(input: BridgeInput, seq: number | null, commandId: CommandId | null, deadline: number): void {
		if (input.kind === "hold") this.requested = input.keys;
		else if (input.kind === "release") this.requested = [];

		this.queue.push({ seq, input, commandId, deadline });

		if (this.queue.length > STATUS_MEMORY) this.queue.shift();
	}

	/**
	 * Takes what the mod has passed, as of `reached`, out of the queue: the commands and the held keys become applied, a release released.
	 * An input the mod's tick refused (a click on a screen that was gone) is rejected instead, and changes no held keys.
	 */
	private settle(reached: Reached): void {
		const covered = (q: Queued): boolean => q.seq !== null && q.seq <= reached.seq;

		for (const { seq, input, commandId, deadline } of this.queue.filter(covered)) {
			const status = commandId === null ? undefined : this.statuses.get(commandId);

			if (seq !== null && reached.refused.has(seq)) {
				if (status !== undefined) this.statuses.set(status.commandId, { commandId: status.commandId, state: "rejected", reason: "stale-screen", endedAt: bridgeInstant(reached.at) });

				continue;
			}

			if (input.kind === "hold") this.appliedHold = { keys: input.keys, until: Math.min(deadline, reached.at + MAX_HOLD_MS) };
			else if (input.kind === "release") {
				this.appliedHold = null;
				this.releasedAt = reached.at;
			}

			if (status !== undefined) this.statuses.set(status.commandId, { commandId: status.commandId, state: "applied", appliedAt: bridgeInstant(reached.at), endedAt: bridgeInstant(input.kind === "hold" ? deadline : reached.at) });
		}

		this.queue = this.queue.filter((q) => !covered(q));
	}

	private refuse(commandId: CommandId, reason: SubmitRefusal, now: number): AdmissionReceipt {
		const receipt: AdmissionReceipt = { commandId, boot: this.boot, duplicate: false, result: "rejected", reason };
		this.remember(commandId, receipt, { commandId, state: reason === "expired" ? "expired" : "rejected", reason, endedAt: bridgeInstant(now) });

		return receipt;
	}

	private remember(commandId: CommandId, receipt: AdmissionReceipt, status: CommandStatus): void {
		this.receipts.set(commandId, receipt);
		this.statuses.set(commandId, status);

		for (const oldest of this.receipts.keys()) {
			if (this.receipts.size <= STATUS_MEMORY) break;
			this.receipts.delete(oldest);
			this.statuses.delete(oldest);
		}
	}

	/** One `/input` request. 2xx is queued, with the mod's number from the body; 429 is a full queue, any other 4xx is refused, and everything else is unknown. */
	private async post(body: InputBody, kind: BridgeInput["kind"], command: CommandId | null = null): Promise<Sent> {
		const { trace } = this;
		const at = trace.now();
		const span = { span: "input" as const, at: tenths(at), kind, command, seq: null, status: null, received_at_ms: null, bridge: null };

		const answer = await Result.tryPromise(() =>
			this.send(`${this.options.baseUrl}/input`, {
				method: "POST",
				headers: { ...this.auth, "Content-Type": "application/json" },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(this.timeoutMs),
			}),
		);

		if (answer.isErr()) {
			trace.write({ ...span, ms: tenths(trace.now() - at) });

			return { kind: "unknown", message: `POST /input: ${String(answer.error.cause ?? answer.error.message)}` };
		}

		const response = answer.value;
		const text = await response.text().catch(() => "");
		const seq = response.ok ? seqOf(text) : null;
		const received = Number(response.headers.get("X-Received-At-Ms") ?? Number.NaN);
		trace.write({ ...span, seq, status: response.status, received_at_ms: Number.isFinite(received) ? received : null, bridge: serverTiming(response.headers.get("Server-Timing")), ms: tenths(trace.now() - at) });

		if (response.ok) return { kind: "queued", seq };

		if (response.status === 429) return { kind: "refused", reason: "queue-full" };

		if (response.status >= 400 && response.status < 500) return { kind: "refused", reason: "unsupported" };

		return { kind: "unknown", message: `POST /input answered ${response.status}` };
	}

	/** The fence takes hold here at once. The release is sent too; if it is lost, the holds still end at their own `hold_ms`. */
	async revoke(session: ControlSessionId, generation: number): PortResult<StopReceipt> {
		if (this.native) return this.native.revoke(session);
		const installedAt = this.now();

		if (session === this.session) {
			this.generation = Math.max(this.generation, generation);
			const released = await this.post({ release_all: true }, "release");

			if (released.kind === "queued") this.noteQueued({ kind: "release" }, released.seq, null, 0);
		}

		return Result.ok({ generation: this.generation, installedAt: bridgeInstant(installedAt) });
	}

	/**
	 * Ends another process's control session `session` if it still holds control, so its keys are released: `not-held` when it ended or a newer session replaced it, which is left alone.
	 * A mod without control routes has no sessions to end: its holds lapse at their own `hold_ms`.
	 */
	async releaseSession(session: ControlSessionId): PortResult<"released" | "not-held" | "no-control-routes"> {
		const control = await this.probeControl();

		if (control.isErr()) return Result.err(control.error);

		return this.native ? this.native.release(session) : Result.ok("no-control-routes");
	}

	async readChat(after: number): PortResult<ChatRead> {
		const answer = await this.get(`/chat?after=${after}`);

		if (answer.isErr()) return Result.err(answer.error);

		if (!answer.value.ok) {
			await answer.value.arrayBuffer();

			return Result.err(new PortError({ message: `GET /chat answered ${answer.value.status}` }));
		}

		// SAFETY: a response body that parses is JSON data; parseChatRead checks its shape.
		const body = await Result.tryPromise(() => answer.value.json() as Promise<JsonValue>);

		if (body.isErr()) return Result.err(new PortError({ message: "GET /chat did not answer JSON" }));

		return parseChatRead(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	async sendChat(id: ChatSendId, text: string): PortResult<void> {
		const answer = await Result.tryPromise(() =>
			this.send(`${this.options.baseUrl}/chat`, {
				method: "POST",
				headers: { ...this.auth, "Content-Type": "application/json" },
				body: JSON.stringify({ id, text }),
				signal: AbortSignal.timeout(this.options.sendChatTimeoutMs ?? 3000),
			}),
		);

		if (answer.isErr()) return Result.err(new PortError({ message: `POST /chat: ${String(answer.error.cause ?? answer.error.message)}` }));
		const { value: response } = answer;
		// SAFETY: a response body that parses is JSON data; parseChatSent checks its shape.
		const body = await Result.tryPromise(() => response.json() as Promise<JsonValue>);

		if (!response.ok) return Result.err(new PortError({ message: `POST /chat answered ${response.status}${body.isOk() ? ` ${JSON.stringify(body.value)}` : ""}` }));

		if (body.isErr()) return Result.err(new PortError({ message: "POST /chat did not answer JSON" }));

		return parseChatSent(body.value).mapError((error) => new PortError({ message: error.message }));
	}

	/** `GET /input`: how far the mod's tick has got. The time it applied the newest input is mapped by how long ago the mod says that was. */
	private async reached(): PortResult<Reached> {
		const answer = await this.get("/input");

		if (answer.isErr()) return Result.err(answer.error);

		if (!answer.value.ok) {
			await answer.value.arrayBuffer();

			return Result.err(new PortError({ message: `GET /input answered ${answer.value.status}` }));
		}

		const body = await Result.tryPromise(() => answer.value.json());

		if (body.isErr() || !Value.Check(AppliedBody, body.value)) return Result.err(new PortError({ message: "GET /input came back unreadable" }));
		const { applied_seq: seq, applied_at_ms: appliedAt, now_ms: now, refused_seqs: refused = [], received_at_ms: received } = body.value;

		if (received !== undefined && seq > 0 && seq !== this.tickTraced) {
			this.tickTraced = seq;
			this.trace.write({ span: "tick", at: tenths(this.trace.now() - (now - received)), ms: appliedAt - received, seq });
		}

		return Result.ok({ seq, at: this.now() - (seq === 0 ? 0 : Math.max(0, now - appliedAt)), refused: new Set(refused) });
	}

	async status(_session: ControlSessionId): PortResult<InputStatus> {
		if (this.native) return this.native.status();
		const reached = await this.reached();

		if (reached.isErr()) return Result.err(reached.error);
		this.settle(reached.value);
		const now = this.now();
		const held = this.appliedHold !== null && this.appliedHold.until > now ? this.appliedHold.keys : [];
		const commands = [...this.statuses.values()].slice(-64).map((c): CommandStatus => (c.state === "applied" && c.endedAt !== undefined && c.endedAt <= now && c.appliedAt !== c.endedAt ? { ...c, state: "expired" } : c));

		return Result.ok({ boot: this.boot, generation: this.generation, commands, held, releasedAt: this.releasedAt === null ? null : bridgeInstant(this.releasedAt) });
	}
}
