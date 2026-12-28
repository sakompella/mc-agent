import { readFileSync } from "node:fs";
import { join } from "node:path";
import { systemClock } from "../src/bridge/clock.ts";
import { bridgeInstant, type ChatSendId, commandId, sessionId } from "../src/bridge/ids.ts";
import type { Ahead, GridFrom } from "../src/bridge/height-grid.ts";
import { BridgePort, type PngLevel } from "../src/bridge/bridge-port.ts";
import type { ReadRefusal } from "../src/bridge/frame-reads.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { SimChat } from "./sim/sim-chat.ts";
import { SimModEvents } from "./sim/sim-mod-events.ts";
import { SimSubtitles } from "./sim/sim-subtitles.ts";
import type { BridgeInput, ControlSession, SubmitCommand } from "../src/bridge/port.ts";

export const FRAME = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

export const TOKEN = "test-token";

/** A body of the mod's `GET /height-grid`, as mod/README.md shows it. */
export const MOD_GRID = {
	turn: "grid turned 30° left of your view",
	rows: [
		["0", "0", "+1", ">=+2?", "?"],
		["0", "0", "0", "<=-1?", "?"],
		["0", "0", "-1..+1?", "?", "?"],
		["0", "-6", "-6", "?", "?"],
		["0", "0", "0", "0", "?"],
	],
	near: {
		here: { ground: "0" },
		forward: [{ ground: "0" }, { ground: "-7", fluid: "water" }, { ground: "<=-8?" }],
		back: [{ ground: "0" }, { ground: "0" }, { ground: "0" }],
		left: [{ ground: "0" }, { ground: "0" }, { ground: "0" }],
		right: [{ ground: "0" }, { ground: "0" }, { ground: "+1" }],
	},
};

/** One of the mod's reads of a frame, as it answers over HTTP: the body, or the status it answers instead. */
export class ReadEndpoint {
	/** 404 for a mod without the endpoint, 503 for none for that frame. */
	body: object | 404 | 503 = 404;
	/** The frame the mod says its answer is of; null answers with the frame asked for. */
	frame: string | null = null;
	/** A cold lease answers 503 on the warm request, then produces answers for later frames. */
	cold = false;
	/** The `frame` query of every request, in order. */
	readonly asked: (string | null)[] = [];
	/** The whole query string of every request, in order. */
	readonly queries: string[] = [];
	/** A mod older than a query: any request whose query has this in it is answered 400. */
	refuses: string | null = null;

	answer(request: Request): Response {
		this.asked.push(new URL(request.url).searchParams.get("frame"));
		this.queries.push(new URL(request.url).search);

		if (this.cold) {
			this.cold = false;

			return new Response("", { status: 503 });
		}

		if (this.refuses !== null && new URL(request.url).search.includes(this.refuses)) return new Response("", { status: 400 });

		if (this.body === 404 || this.body === 503) return new Response("", { status: this.body });

		return Response.json(this.body, { headers: { "X-Frame-Id": this.frame ?? new URL(request.url).searchParams.get("frame") ?? "" } });
	}
}

/**
 * The current lamo bridge as mod/README.md describes it, over real HTTP: the control session and `/input` of the mod with control routes
 * (`test/sim/mod-bridge.ts`), `/health`, `/frame` and, when asked, `/screen`, `/height-grid`, `/crosshair`, `/entities`, `/visible-surfaces` and `/screen-cues`.
 */
export class FakeBridge extends ModBridge {
	/** Every path asked for, in order. */
	readonly paths: string[] = [];
	/** The `format` and `level` queries of every `/frame` request, in order. */
	readonly frameFormats: (string | null)[] = [];
	readonly frameLevels: (string | null)[] = [];
	readonly framePositions: (string | null)[] = [];
	screen: object | null = null;
	/** The number of the frame served now. A test that has a read answer something else for the next look serves the next frame too, as the port asks once per frame. */
	frameId = 7;
	readonly height = new ReadEndpoint();
	readonly crosshair = new ReadEndpoint();
	readonly entities = new ReadEndpoint();
	readonly surfaces = new ReadEndpoint();
	readonly cues = new ReadEndpoint();
	private readonly reads = new Map([
		["/height-grid", this.height],
		["/crosshair", this.crosshair],
		["/entities", this.entities],
		["/visible-surfaces", this.surfaces],
		["/screen-cues", this.cues],
	]);
	frameStatus = 200;
	/** Every `/frame` body sends its first bytes, then nothing more, as a client too loaded to finish it. */
	frameStalls = false;
	/** The `X-Screen-Id` of every frame; null for an older mod that sends none. */
	screenId: number | null = null;
	/** Headers every frame adds, such as its camera's. */
	frameHeaders: Record<string, string> = {};
	/** The `X-Frame-Width` and `X-Frame-Height` of every frame; null to send neither. */
	frameSize: { width: number; height: number } | null = { width: 640, height: 360 };
	/** The game client's chat, which the fake serves at `/chat` as the mod does. */
	readonly chat = new SimChat({ salt: "fake", capacity: 5 });
	/** The game client's caption changes, which the fake serves at `/subtitles` as the mod does. */
	readonly captions = new SimSubtitles("fake", 5);
	/** The game client's hurt, whisper and connection events, which the fake serves at `/game-events` as the mod does. */
	readonly modEvents = new SimModEvents("fake", 5);
	/** What the chat endpoint answers instead of its usual answer: a status, or `drop` to take the request and never answer. */
	chatMode: "ok" | 409 | 500 | "garbage" | "drop-send" = "ok";

	/** The mod's epoch milliseconds. A test that needs exact times replaces it. */
	wall = (): number => Date.now();

	constructor(port = 0) {
		super(TOKEN, port);
	}

	protected override async handle(request: Request): Promise<Response> {
		if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
		const path = new URL(request.url).pathname;
		this.paths.push(path);

		const read = this.reads.get(path);

		if (read !== undefined) return read.answer(request);

		if (path === "/screen") return this.screen === null ? new Response("not found", { status: 404 }) : Response.json(this.screen);

		if (path === "/frame") {
			this.frameFormats.push(new URL(request.url).searchParams.get("format"));
			this.frameLevels.push(new URL(request.url).searchParams.get("level"));
			this.framePositions.push(new URL(request.url).searchParams.get("position"));

			return this.frameResponse();
		}

		if (path === "/chat") return this.handleChat(request);

		if (path === "/game-events") {
			const read = this.modEvents.read(Number(new URL(request.url).searchParams.get("after") ?? 0));

			return Response.json({ boot: read.boot, oldest: read.oldest, newest: read.newest, events: read.events.map(({ seq, event }) => ({ seq, ...event })) });
		}

		if (path === "/subtitles") {
			const read = this.captions.read(Number(new URL(request.url).searchParams.get("after") ?? 0));

			return Response.json({
				boot: read.boot,
				oldest: read.oldest,
				newest: read.newest,
				events: read.events.map(({ seq, rows }) => ({ seq, rows: rows.map(({ text, cue }) => (cue === null ? { text } : { text, cue })) })),
			});
		}

		return super.handle(request);
	}

	private frameResponse(): Response {
		if (this.frameStatus !== 200) return new Response(this.frameStalls ? stalling(FRAME) : "", { status: this.frameStatus });
		const headers = new Headers({ "X-Frame-Id": String(this.frameId), "X-Age-Ms": "12", "X-Captured-At-Ms": String(this.wall() - 12), ...this.frameHeaders });

		if (this.screenId !== null) headers.set("X-Screen-Id", String(this.screenId));

		if (this.frameSize !== null) {
			headers.set("X-Frame-Width", String(this.frameSize.width));
			headers.set("X-Frame-Height", String(this.frameSize.height));
		}

		return new Response(this.frameStalls ? stalling(FRAME) : FRAME, { headers });
	}

	private async handleChat(request: Request): Promise<Response> {
		if (this.chatMode === 409 || this.chatMode === 500) return Response.json({ error: "Not in a world" }, { status: this.chatMode });

		if (this.chatMode === "garbage") return Response.json({ events: "none" });

		if (request.method === "GET") {
			const read = this.chat.read(Number(new URL(request.url).searchParams.get("after") ?? 0));

			return Response.json({ boot: read.boot, oldest: read.oldest, newest: read.newest, events: read.events.map((e) => ({ seq: e.seq, sender: e.sender, own: e.own, text: e.text })) });
		}

		// SAFETY: the tests send only bodies the port built.
		const body = (await request.json()) as { id: string; text: string };
		// SAFETY: the id is whatever the port sent; the fake keeps it as the mod does.
		const sent = this.chat.send(body.id as ChatSendId, body.text);

		if (this.chatMode === "drop-send") return new Promise<Response>(() => undefined);

		return Response.json({ ok: true, id: body.id, duplicate: sent });
	}
}

/** A body that sends the first half of `bytes` and then nothing, never ending. */
export const stalling = (bytes: Uint8Array): ReadableStream<Uint8Array> => new ReadableStream({ start: (controller) => controller.enqueue(bytes.slice(0, bytes.length / 2)) });

export type Reads = {
	heightGrid?: boolean;
	gridNames?: boolean;
	gridAhead?: Ahead;
	gridFrom?: GridFrom;
	onRefusedRead?: (refusal: ReadRefusal) => void;
	crosshair?: boolean;
	entities?: boolean;
	visibleSurfaces?: boolean;
	itemNames?: boolean;
	screenCues?: boolean;
	subtitles?: boolean;
	coordinates?: boolean;
	pngLevel?: PngLevel;
};

/** A port of `bridge`. Its timeout only bounds a hang unless a test of the timeout names a short one, since an answer takes long on a loaded host. */
export const portOf = (bridge: FakeBridge, reads: Reads = {}, timeoutMs = 10_000) =>
	new BridgePort({ baseUrl: bridge.url, token: TOKEN, clock: systemClock, timeoutMs, sendChatTimeoutMs: timeoutMs, ...reads });

export const SESSION = sessionId("live-test");

export async function opened(bridge: FakeBridge): Promise<{ port: BridgePort; control: ControlSession }> {
	const port = portOf(bridge);
	(await port.capabilities()).unwrap("capabilities");
	const control = (await port.acquire(SESSION)).unwrap("acquire");

	return { port, control };
}

let n = 0;

export const command = (port: BridgePort, control: ControlSession, input: BridgeInput, leaseMs = 250, id?: string): SubmitCommand => ({
	session: control.id,
	generation: control.generation,
	sequence: ++n,
	commandId: commandId(id ?? `c${n}`),
	sourceFrame: { boot: port.boot, seq: 1 },
	deadline: bridgeInstant(systemClock.now() + leaseMs),
	input,
});
