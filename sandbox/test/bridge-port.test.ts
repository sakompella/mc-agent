import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import type { AcceptedAction, ActionOutcome, ClickTarget, EventBody, MotorIntent } from "../src/bridge/domain.ts";
import { bridgeInstant, type ChatSendId, chatSendId, commandId, fence, instant, mintId, observationId, sessionId } from "../src/bridge/ids.ts";
import { InputController } from "../src/bridge/input-controller.ts";
import type { Ahead, GridFrom, HeightGrid } from "../src/bridge/height-grid.ts";
import { BridgePort, type PngLevel } from "../src/bridge/bridge-port.ts";
import type { ReadRefusal } from "../src/bridge/frame-reads.ts";
import { ModBridge } from "./sim/mod-bridge.ts";
import { SimChat } from "./sim/sim-chat.ts";
import { SimModEvents } from "./sim/sim-mod-events.ts";
import { SimSubtitles } from "./sim/sim-subtitles.ts";
import { parseModScreen } from "../src/bridge/mod-screen.ts";
import type { JsonValue } from "@earendil-works/chord";
import type { BridgeInput, ControlSession, SubmitCommand } from "../src/bridge/port.ts";

const FRAME = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const TOKEN = "test-token";

/** A body of the mod's `GET /height-grid`, as mod/README.md shows it. */
const MOD_GRID = {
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
class ReadEndpoint {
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
class FakeBridge extends ModBridge {
	/** Every path asked for, in order. */
	readonly paths: string[] = [];
	/** The `format` and `level` queries of every `/frame` request, in order. */
	readonly frameFormats: (string | null)[] = [];
	readonly frameLevels: (string | null)[] = [];
	readonly framePositions: (string | null)[] = [];
	screen: object | null = null;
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
		const headers = new Headers({ "X-Frame-Id": "7", "X-Age-Ms": "12", "X-Captured-At-Ms": String(this.wall() - 12), ...this.frameHeaders });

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
const stalling = (bytes: Uint8Array): ReadableStream<Uint8Array> => new ReadableStream({ start: (controller) => controller.enqueue(bytes.slice(0, bytes.length / 2)) });

type Reads = {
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

const portOf = (bridge: FakeBridge, timeoutMs = 150, reads: Reads = {}) => new BridgePort({ baseUrl: bridge.url, token: TOKEN, clock: systemClock, timeoutMs, sendChatTimeoutMs: timeoutMs, ...reads });

const SESSION = sessionId("live-test");

async function opened(bridge: FakeBridge, timeoutMs?: number): Promise<{ port: BridgePort; control: ControlSession }> {
	const port = portOf(bridge, timeoutMs);
	(await port.capabilities()).unwrap("capabilities");
	const control = (await port.acquire(SESSION)).unwrap("acquire");

	return { port, control };
}

let n = 0;

const command = (port: BridgePort, control: ControlSession, input: BridgeInput, leaseMs = 250, id?: string): SubmitCommand => ({
	session: control.id,
	generation: control.generation,
	sequence: ++n,
	commandId: commandId(id ?? `c${n}`),
	sourceFrame: { boot: port.boot, seq: 1 },
	deadline: bridgeInstant(systemClock.now() + leaseMs),
	input,
});

describe("BridgePort over the current bridge", () => {
	test("the fake bridge takes only a loopback port nobody else listens on, so no other program can answer for it", () => {
		const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not the bridge", { status: 404 }) });

		try {
			expect(() => new FakeBridge(other.port)).toThrow();
		} finally {
			void other.stop(true);
		}
	});

	test("without GET /screen the frames carry no screen", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(false);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame).toMatchObject({ ref: { seq: 7 }, screenId: null, ageMsAtFetch: 12, screen: null });
		bridge.screenId = 4;
		expect((await port.newestFrame()).unwrap("numbered frame")).toMatchObject({ screenId: 4 });
		bridge.frameStatus = 503;
		expect((await port.newestFrame()).unwrap("503")).toBeNull();
		bridge.stop();
	});

	test("a frame whose body stalls past the timeout is an error of the port, whatever its status", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("capabilities");
		bridge.frameStalls = true;

		for (const status of [200, 429, 503]) {
			bridge.frameStatus = status;
			expect((await port.newestFrame()).isErr()).toBe(true);
		}

		bridge.stop();
	});

	test("a frame's camera is its X-Camera-Pitch and X-Camera-Yaw, and none when either is missing or out of range", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		const cases: [Record<string, string>, { pitch: number; yaw: number } | null][] = [
			[
				{ "X-Camera-Pitch": "-12.3", "X-Camera-Yaw": "90.0" },
				{ pitch: -12.3, yaw: 90 },
			],
			[
				{ "X-Camera-Pitch": "90.0", "X-Camera-Yaw": "-180.0" },
				{ pitch: 90, yaw: -180 },
			],
			[{}, null],
			[{ "X-Camera-Pitch": "0.0" }, null],
			[{ "X-Camera-Pitch": "0.0", "X-Camera-Yaw": "180.0" }, null],
			[{ "X-Camera-Pitch": "-90.1", "X-Camera-Yaw": "0.0" }, null],
			[{ "X-Camera-Pitch": "level", "X-Camera-Yaw": "0.0" }, null],
		];

		for (const [headers, camera] of cases) {
			bridge.frameHeaders = headers;
			expect((await port.newestFrame()).unwrap("frame")?.camera).toEqual(camera);
		}

		bridge.stop();
	});

	test("a frame's in-block position is its X-In-Block, and none when it is missing, short or a part is out of 0 to under 1", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		const cases: [Record<string, string>, { x: number; y: number; z: number } | null][] = [
			[{ "X-In-Block": "0.7,0.0,0.99" }, { x: 0.7, y: 0, z: 0.99 }],
			[{}, null],
			[{ "X-In-Block": "0.7,0.0" }, null],
			[{ "X-In-Block": "0.7,0.0,0.1,0.2" }, null],
			[{ "X-In-Block": "1.0,0.0,0.0" }, null],
			[{ "X-In-Block": "-0.1,0.0,0.0" }, null],
		];

		for (const [headers, inBlock] of cases) {
			bridge.frameHeaders = headers;
			expect((await port.newestFrame()).unwrap("frame")?.inBlock).toEqual(inBlock);
		}

		bridge.stop();
	});

	test("a run with the coordinates read asks the mod for the position, which is the frame's X-Position and none when missing or not three numbers; any other run asks for none and reads none", async () => {
		const bridge = new FakeBridge();
		const asking = portOf(bridge, 150, { coordinates: true });

		const cases: [Record<string, string>, { x: number; y: number; z: number } | null][] = [
			[{ "X-Position": "-12.3,64.0,5.5" }, { x: -12.3, y: 64, z: 5.5 }],
			[{}, null],
			[{ "X-Position": "1,2" }, null],
			[{ "X-Position": "1,2,3,4" }, null],
			[{ "X-Position": "a,b,c" }, null],
		];

		for (const [headers, coordinates] of cases) {
			bridge.frameHeaders = headers;
			expect((await asking.newestFrame()).unwrap("frame")?.coordinates).toEqual(coordinates);
		}

		bridge.frameHeaders = { "X-Position": "1,2,3" };
		expect((await portOf(bridge).newestFrame()).unwrap("frame")?.coordinates).toBeNull();
		expect(bridge.framePositions).toEqual([...cases.map(() => "1"), null]);
		bridge.stop();
	});

	test("a frame request names a PNG level only when the run sets one, so without --png-level it is the request an older mod takes", async () => {
		const bridge = new FakeBridge();
		await portOf(bridge).newestFrame();
		await portOf(bridge, 150, { pngLevel: 0 }).newestFrame();
		await portOf(bridge, 150, { pngLevel: 9 }).newestFrame();
		expect(bridge.frameLevels).toEqual([null, "0", "9"]);
		bridge.stop();
	});

	test("a frame asked for without its pixels names format=none and no PNG level, and comes with its number and size but no image", async () => {
		const bridge = new FakeBridge();
		const frame = (await portOf(bridge, 150, { pngLevel: 9 }).newestFrame(false)).unwrap("frame");
		expect(frame).toMatchObject({ ref: { seq: 7 }, png: null, size: { width: 640, height: 360 } });
		expect(bridge.frameFormats).toEqual(["none"]);
		expect(bridge.frameLevels).toEqual([null]);
		bridge.stop();
	});

	test("with GET /screen the mod's screen state comes with every frame, in the agent's closed shape", async () => {
		const bridge = new FakeBridge();
		bridge.screen = { screen: "inventory", title: "Inventory", slots: [{ index: 3, name: "oak_log", count: 4 }], x: 12 };
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(true);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame?.screen).toEqual({
			kind: "inventory",
			title: "Inventory",
			hud: null,
			hotbar: null,
			slots: [{ slot: 3, place: null, item: "oak_log", count: 4, tooltip: null }],
			carried: null,
			effects: null,
			inventory: null,
			sky: null,
			weather: null,
		});
		bridge.stop();
	});

	test("with the height grid off, GET /height-grid is never asked and frames carry none", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("caps");
		expect((await port.newestFrame()).unwrap("frame")?.heightGrid).toBeNull();
		expect(bridge.paths).not.toContain("/height-grid");
		bridge.stop();
	});

	test("warming a cold lease gives the first picture its own grid", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.cold = true;
		const port = portOf(bridge, 150, { heightGrid: true });
		await port.warmReads();
		expect(bridge.paths[0]).toBe("/height-grid");
		expect((await port.newestFrame()).unwrap("first picture")?.heightGrid).toEqual(MOD_GRID);
		bridge.stop();
	});

	test("warming is a no-op when off and stops at an absent endpoint", async () => {
		const bridge = new FakeBridge();
		await portOf(bridge).warmReads();
		expect(bridge.paths).toEqual([]);
		const port = portOf(bridge, 150, { heightGrid: true });
		await port.warmReads();
		expect(bridge.paths).toEqual(["/height-grid"]);
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("old mod")?.heightGrid).toBeNull();
		bridge.stop();
	});

	test("with the height grid on, each frame carries the mod's grid of that frame; none for it, another frame's, a bad body or no endpoint leave it out and the frame still comes", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		const port = portOf(bridge, 150, { heightGrid: true });
		expect((await port.newestFrame()).unwrap("frame")?.heightGrid).toEqual(MOD_GRID);
		bridge.height.body = 503;
		expect((await port.newestFrame()).unwrap("503")).toMatchObject({ ref: { seq: 7 }, heightGrid: null });
		bridge.height.body = { ...MOD_GRID, block: "lava" };
		expect((await port.newestFrame()).unwrap("extra key")?.heightGrid).toBeNull();
		bridge.height.body = MOD_GRID;
		bridge.height.frame = "6";
		expect((await port.newestFrame()).unwrap("another frame's grid")?.heightGrid).toBeNull();
		bridge.height.frame = null;
		bridge.height.body = 404;
		expect((await port.newestFrame()).unwrap("404")?.heightGrid).toBeNull();
		const asked = bridge.paths.filter((p) => p === "/height-grid").length;
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("after 404")?.heightGrid).toBeNull();
		expect(bridge.paths.filter((p) => p === "/height-grid").length).toBe(asked);
		bridge.stop();
	});

	test("a grid reaching K blocks ahead is asked with ahead=K after names=1, 5 is asked as before, and the grid's text says how many cells the body has", async () => {
		const wide = (width: number) => ({ turn: MOD_GRID.turn, near: MOD_GRID.near, rows: MOD_GRID.rows.map((row) => Array.from({ length: width }, (_, i) => row[i % row.length] ?? "?")) });
		const wideNamed = (width: number) => ({ ...wide(width), names: MOD_GRID.rows.map(() => Array.from({ length: width }, () => "grass_block")) });

		const bridge = new FakeBridge();
		bridge.height.body = wide(8);
		const port = portOf(bridge, 150, { heightGrid: true, gridAhead: 8 });
		expect((await port.newestFrame()).unwrap("ahead 8")?.heightGrid).toEqual(wide(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&ahead=8&near=1");
		bridge.height.body = wideNamed(8);
		expect((await portOf(bridge, 150, { heightGrid: true, gridNames: true, gridAhead: 8 }).newestFrame()).unwrap("names, ahead 8")?.heightGrid).toEqual(wideNamed(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1&ahead=8&near=1");
		bridge.height.body = MOD_GRID;

		for (const reads of [{ heightGrid: true }, { heightGrid: true, gridAhead: 5 as const }]) {
			expect((await portOf(bridge, 150, reads).newestFrame()).unwrap("no ahead")?.heightGrid).toEqual(MOD_GRID);
			expect(bridge.height.queries.at(-1)).toBe("?frame=7&near=1");
		}

		const asked = portOf(bridge, 150, { heightGrid: true, gridAhead: 8 });
		expect((await asked.newestFrame()).unwrap("a body narrower than asked")?.heightGrid).toEqual(MOD_GRID);
		bridge.height.body = wide(9);
		expect((await asked.newestFrame()).unwrap("more than asked")?.heightGrid).toBeNull();
		bridge.height.body = wide(8);
		expect((await portOf(bridge, 150, { heightGrid: true }).newestFrame()).unwrap("ahead not asked")?.heightGrid).toBeNull();
		bridge.stop();
	});

	test("own-column reads keep names, ahead and frame identity, with unchanged default queries", async () => {
		const bridge = new FakeBridge();

		try {
			for (const ahead of [5, 10] as const)
				for (const names of [false, true]) {
					const rows = MOD_GRID.rows.map((row) => ["?", ...Array.from({ length: ahead }, (_, j) => row[j % row.length] ?? "?")]);
					const own: HeightGrid = { turn: MOD_GRID.turn, rows, from: 0, near: MOD_GRID.near };

					if (names) own.names = rows.map((row) => row.map(() => "stone"));
					bridge.height.body = own;
					const port = portOf(bridge, 150, { heightGrid: true, gridNames: names, gridAhead: ahead, gridFrom: 0 });
					expect((await port.newestFrame()).unwrap("own frame")?.heightGrid).toEqual(own);
					expect(bridge.height.queries.at(-1)).toBe(`?frame=7${names ? "&names=1" : ""}${ahead === 10 ? "&ahead=10" : ""}&from=0&near=1`);
					bridge.height.frame = "6";
					expect((await port.newestFrame()).unwrap("wrong frame")?.heightGrid).toBeNull();
					bridge.height.frame = null;
				}

			bridge.height.body = MOD_GRID;

			for (const gridFrom of [undefined, 1] as const) {
				expect((await portOf(bridge, 150, { heightGrid: true, gridFrom }).newestFrame()).unwrap("default frame")?.heightGrid).toEqual(MOD_GRID);
				expect(bridge.height.queries.at(-1)).toBe("?frame=7&near=1");
			}

			bridge.height.refuses = "from";
			const refusals: ReadRefusal[] = [];
			const port = portOf(bridge, 150, { heightGrid: true, gridFrom: 0, onRefusedRead: (r) => refusals.push(r) });
			await port.newestFrame();
			const count = bridge.height.queries.length;
			await port.newestFrame();
			expect(bridge.height.queries).toHaveLength(count);
			expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=7&from=0&near=1", status: 400 }]);
		} finally {
			bridge.stop();
		}
	});

	test("a mod that refuses the query with 400 is told once to the run, and the read is not asked again", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.refuses = "ahead";
		const refusals: ReadRefusal[] = [];
		const port = portOf(bridge, 150, { heightGrid: true, gridAhead: 8, onRefusedRead: (refusal) => refusals.push(refusal) });
		await port.warmReads();
		expect((await port.newestFrame()).unwrap("refused")?.heightGrid).toBeNull();
		expect((await port.newestFrame()).unwrap("refused again")?.heightGrid).toBeNull();
		expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=0&ahead=8&near=1", status: 400 }]);
		expect(bridge.height.queries).toEqual(["?frame=0&ahead=8&near=1"]);
		bridge.stop();
	});

	test("a read refused with 400 does not stop the other reads, and a refusal nobody listens for is no error", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.height.refuses = "frame";
		bridge.crosshair.body = { name: null };
		const port = portOf(bridge, 150, { heightGrid: true, crosshair: true });
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame?.heightGrid).toBeNull();
		expect(frame?.crosshair).toEqual({ kind: "nothing" });
		bridge.stop();
	});

	test("with names off the grid is asked for exactly as before; with them on it is asked with names=1 and a body without names is left out", async () => {
		const named = { ...MOD_GRID, names: MOD_GRID.rows.map((row) => row.map((_, i) => (i < 2 ? "grass_block" : null))) };
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		expect((await portOf(bridge, 150, { heightGrid: true }).newestFrame()).unwrap("names off")?.heightGrid).toEqual(MOD_GRID);
		expect(bridge.height.queries).toEqual(["?frame=7&near=1"]);
		bridge.height.body = named;
		expect((await portOf(bridge, 150, { heightGrid: true }).newestFrame()).unwrap("names sent unasked")?.heightGrid).toBeNull();
		const port = portOf(bridge, 150, { heightGrid: true, gridNames: true });
		expect((await port.newestFrame()).unwrap("names on")?.heightGrid).toEqual(named);
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1&near=1");
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("names missing")?.heightGrid).toBeNull();
		bridge.stop();
	});

	describe.each([
		{ switch: "crosshair", path: "/crosshair", body: { name: "stone", blocks: 4, in_reach: true }, parsed: { kind: "target", name: "stone", blocks: 4, inReach: true } },
		{
			switch: "entities",
			path: "/entities",
			body: { entities: [{ kind: "zombie", box: { left: 0.25, top: 0.5, right: 0.5, bottom: 1 } }] },
			parsed: [{ kind: "zombie", box: { left: 160, top: 180, right: 320, bottom: 360 } }],
		},
		{
			switch: "visibleSurfaces",
			path: "/visible-surfaces",
			body: { surfaces: [{ name: "oak_log", box: { left: 0.5, top: 0.25, right: 0.75, bottom: 0.5 }, cells: 6, turn: { yaw: 20, pitch: -5 }, blocks: 7 }] },
			parsed: [{ name: "oak_log", box: { left: 320, top: 90, right: 480, bottom: 180 }, cells: 6, turn: { yaw: 20, pitch: -5 }, blocks: 7 }],
		},
		{
			switch: "screenCues",
			path: "/screen-cues",
			body: { crack: 4, attack: { where: "hotbar", eighths: 5 }, overlays: ["fire", "powder_snow"], furnace: { arrow: 3 }, action_bar: "Sleeping through the night" },
			parsed: {
				crack: 4,
				attack: { where: "hotbar", eighths: 5 },
				overlays: ["fire", "powderSnow"],
				furnace: { arrow: 3 },
				actionBar: "Sleeping through the night",
			},
		},
	] as const)("the --$switch switch", (read) => {
		const endpoint = (bridge: FakeBridge) => ({ crosshair: bridge.crosshair, entities: bridge.entities, visibleSurfaces: bridge.surfaces, screenCues: bridge.cues })[read.switch];

		test("off: its path is never asked, even when the mod serves it, and frames carry none", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;

			const port = portOf(bridge, 150, {
				heightGrid: true,
				crosshair: read.switch !== "crosshair",
				entities: read.switch !== "entities",
				visibleSurfaces: read.switch !== "visibleSurfaces",
				screenCues: read.switch !== "screenCues",
			});

			await port.warmReads();
			expect((await port.newestFrame()).unwrap("frame")?.[read.switch]).toBeNull();
			expect(bridge.paths).not.toContain(read.path);
			bridge.stop();
		});

		test("on: each frame carries the mod's answer of that same frame, and asks for that frame", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;
			const port = portOf(bridge, 150, { [read.switch]: true });
			expect((await port.newestFrame()).unwrap("frame")?.[read.switch]).toEqual(read.parsed);
			expect(endpoint(bridge).asked).toEqual(["7"]);
			bridge.stop();
		});

		test("on: another frame's answer, none for it (503), a malformed body, a coordinate or an extra key leave it null and the frame still comes", async () => {
			const bridge = new FakeBridge();
			const mod = endpoint(bridge);
			const port = portOf(bridge, 150, { [read.switch]: true });
			mod.body = read.body;
			mod.frame = "6";
			expect((await port.newestFrame()).unwrap("another frame")).toMatchObject({ ref: { seq: 7 }, [read.switch]: null });
			mod.frame = null;
			mod.body = 503;
			expect((await port.newestFrame()).unwrap("503")).toMatchObject({ ref: { seq: 7 }, [read.switch]: null });
			mod.body = { ...read.body, pos: [10, 64, -3] };
			expect((await port.newestFrame()).unwrap("a coordinate under an extra key")?.[read.switch]).toBeNull();
			mod.body = {
				crosshair: { name: "x=10 y=64" },
				entities: { entities: [{ kind: "10 64 -3", box: { left: 0, top: 0, right: 1, bottom: 1 } }] },
				visibleSurfaces: { surfaces: [{ name: "Stone 10 64", box: { left: 0, top: 0, right: 1, bottom: 1 }, cells: 1, turn: { yaw: 0, pitch: 0 } }] },
				screenCues: { action_bar: "x".repeat(121) },
			}[read.switch];
			expect((await port.newestFrame()).unwrap("a coordinate for a name")?.[read.switch]).toBeNull();
			mod.body = { unrelated: true };
			expect((await port.newestFrame()).unwrap("malformed")?.[read.switch]).toBeNull();
			mod.body = read.body;
			expect((await port.newestFrame()).unwrap("recovered")?.[read.switch]).toEqual(read.parsed);
			bridge.stop();
		});

		test("on: a mod without it (404) is not asked again", async () => {
			const bridge = new FakeBridge();
			const port = portOf(bridge, 150, { [read.switch]: true });
			expect((await port.newestFrame()).unwrap("404")?.[read.switch]).toBeNull();
			endpoint(bridge).body = read.body;
			expect((await port.newestFrame()).unwrap("after 404")?.[read.switch]).toBeNull();
			expect(bridge.paths.filter((p) => p === read.path)).toHaveLength(1);
			bridge.stop();
		});

		test("on: warming a cold lease gives the first picture its own answer", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;
			endpoint(bridge).cold = true;
			const port = portOf(bridge, 150, { [read.switch]: true });
			await port.warmReads();
			expect(bridge.paths[0]).toBe(read.path);
			expect((await port.newestFrame()).unwrap("first picture")?.[read.switch]).toEqual(read.parsed);
			bridge.stop();
		});
	});

	test("entities are boxed in the pixels of the frame they came with, and a frame without its size carries none", async () => {
		const bridge = new FakeBridge();
		bridge.entities.body = { entities: [{ kind: "cow", box: { left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 } }] };
		bridge.frameSize = { width: 854, height: 480 };
		const port = portOf(bridge, 150, { entities: true });
		expect((await port.newestFrame()).unwrap("source size")?.entities).toEqual([{ kind: "cow", box: { left: 85, top: 96, right: 257, bottom: 192 } }]);
		bridge.frameSize = null;
		expect((await port.newestFrame()).unwrap("no size")?.entities).toBeNull();
		bridge.stop();
	});

	test("a player's name is read as its profile name, and anything else is refused", async () => {
		const bridge = new FakeBridge();
		const player = { kind: "player", box: { left: 0, top: 0, right: 0.5, bottom: 0.5 } };
		bridge.entities.body = { entities: [{ ...player, name: "lamo_e5" }] };
		const port = portOf(bridge, 150, { entities: true });
		expect((await port.newestFrame()).unwrap("named")?.entities).toEqual([{ kind: "player", box: { left: 0, top: 0, right: 320, bottom: 180 }, name: "lamo_e5" }]);
		bridge.entities.body = { entities: [{ ...player, name: "Lamo E5 at 10 64" }] };
		expect((await port.newestFrame()).unwrap("a position for a name")?.entities).toBeNull();
		bridge.stop();
	});

	test("dropped item names are asked for only when the run switches them on, and a name that is not a display name is refused", async () => {
		const bridge = new FakeBridge();
		const item = { kind: "item", box: { left: 0, top: 0, right: 0.5, bottom: 0.5 } };
		bridge.entities.body = { entities: [{ ...item, item: "oak_log" }] };
		const without = portOf(bridge, 150, { entities: true });
		await without.newestFrame();
		expect(bridge.entities.queries.at(-1)).toBe("?frame=7");
		const port = portOf(bridge, 150, { entities: true, itemNames: true });
		expect((await port.newestFrame()).unwrap("named")?.entities).toEqual([{ kind: "item", box: { left: 0, top: 0, right: 320, bottom: 180 }, item: "oak_log" }]);
		expect(bridge.entities.queries.at(-1)).toBe("?frame=7&items=1");
		bridge.entities.body = { entities: [{ ...item, item: "Oak Log 10 64" }] };
		expect((await port.newestFrame()).unwrap("a count for a name")?.entities).toBeNull();
		bridge.stop();
	});

	test("a surface past twelve blocks carries no distance, and one with a distance past twelve is refused", async () => {
		const bridge = new FakeBridge();
		const surface = { name: "stone", box: { left: 0, top: 0, right: 1, bottom: 1 }, cells: 576, turn: { yaw: 0, pitch: 0 } };
		bridge.surfaces.body = { surfaces: [surface] };
		const port = portOf(bridge, 150, { visibleSurfaces: true });
		expect((await port.newestFrame()).unwrap("far")?.visibleSurfaces).toEqual([{ ...surface, box: { left: 0, top: 0, right: 640, bottom: 360 } }]);
		bridge.surfaces.body = { surfaces: [{ ...surface, blocks: 13 }] };
		expect((await port.newestFrame()).unwrap("too precise")?.visibleSurfaces).toBeNull();
		bridge.stop();
	});

	test("a frame that draws no cue is an empty report, and a value past what the game draws is refused", async () => {
		const bridge = new FakeBridge();
		bridge.cues.body = {};
		const port = portOf(bridge, 150, { screenCues: true });
		expect((await port.newestFrame()).unwrap("nothing drawn")?.screenCues).toEqual({ overlays: [] });

		for (const body of [{ crack: 10 }, { attack: { where: "hotbar", eighths: 9 } }, { furnace: { flame: 0 } }, { overlays: ["fire", "fire"] }, { overlays: [] }, { title: "" }]) {
			bridge.cues.body = body;
			expect((await port.newestFrame()).unwrap(JSON.stringify(body))?.screenCues).toBeNull();
		}

		bridge.stop();
	});

	test("with all three switches on, a frame carries all three reads of its own frame", async () => {
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		bridge.crosshair.body = { name: null };
		bridge.entities.body = { entities: [] };
		const frame = (await portOf(bridge, 150, { heightGrid: true, crosshair: true, entities: true }).newestFrame()).unwrap("frame");
		expect(frame).toMatchObject({ heightGrid: MOD_GRID, crosshair: { kind: "nothing" }, entities: [] });
		bridge.stop();
	});
});

describe("clicks over the current bridge", () => {
	/** A click chosen on the frame the fake serves, number 7. */
	const click = (port: BridgePort, control: ControlSession, at: ClickTarget = { x: 0.5, y: 0.5 }, button: "left" | "right" = "left", modifier: "none" | "shift" = "none"): SubmitCommand => ({
		...command(port, control, { kind: "click", at, button, modifier }, 2000),
		sourceFrame: { boot: port.boot, seq: 7 },
	});

	/** A port that has been served the frame the click is chosen on: the fake's frame, number 7. */
	async function seen(bridge: FakeBridge, timeoutMs = 2000): Promise<{ port: BridgePort; control: ControlSession }> {
		const { port, control } = await opened(bridge, timeoutMs);
		(await port.newestFrame()).unwrap("frame");

		return { port, control };
	}

	test("a click goes out with the point, the button, the shift and the screen number of the frame it was chosen on", () =>
		hegel.testAsync(async (tc) => {
			const bridge = new FakeBridge();

			try {
				bridge.screenId = tc.draw(gs.integers({ minValue: 1, maxValue: 1_000_000 }));
				const { port, control } = await seen(bridge);

				const at = {
					x: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })),
					y: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })),
				};

				const button = tc.draw(gs.sampledFrom(["left", "right"] as const));
				const modifier = tc.draw(gs.sampledFrom(["none", "shift"] as const));
				const receipt = (await port.submit(click(port, control, at, button, modifier))).unwrap("submit");
				expect(receipt).toMatchObject({ result: "admitted" });
				expect(bridge.inputs.at(-1)).toEqual({ click: { ...at, button, shift: modifier === "shift", screen: bridge.screenId } });
			} finally {
				bridge.stop();
			}
		}));

	test("named slots reach the bridge unchanged with the frame's private screen identity", () =>
		hegel.testAsync(async (tc) => {
			const bridge = new FakeBridge();

			try {
				bridge.screenId = tc.draw(gs.integers({ minValue: 1, maxValue: 1_000_000 }));
				const { port, control } = await seen(bridge);
				const at = { slot: tc.draw(gs.integers({ minValue: 0, maxValue: 999 })) };
				const button = tc.draw(gs.sampledFrom(["left", "right"] as const));
				const modifier = tc.draw(gs.sampledFrom(["none", "shift"] as const));
				expect((await port.submit(click(port, control, at, button, modifier))).unwrap("submit")).toMatchObject({ result: "admitted" });
				expect(bridge.inputs.at(-1)).toEqual({ click: { ...at, button, shift: modifier === "shift", screen: bridge.screenId } });
			} finally {
				bridge.stop();
			}
		}));

	test("a click chosen on a frame this port never saw the screen number of is refused unsupported and nothing is posted, whatever other frames said", async () => {
		const bridge = new FakeBridge();
		bridge.screenId = 4;
		const { port, control } = await seen(bridge);
		const other = { ...click(port, control), sourceFrame: { boot: port.boot, seq: 3 } };
		expect((await port.submit(other)).unwrap("unknown frame")).toMatchObject({ result: "rejected", reason: "unsupported" });
		expect(bridge.inputs.filter((b) => b.click !== undefined)).toHaveLength(0);
		bridge.stop();
	});

	test("a frame without X-Screen-Id, an older mod, gives a click nothing to name: it is refused unsupported and nothing is posted", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await seen(bridge);
		const posted = bridge.inputs.length;
		expect((await port.submit(click(port, control))).unwrap("click")).toMatchObject({ result: "rejected", reason: "unsupported" });
		expect(bridge.inputs).toHaveLength(posted);
		bridge.stop();
	});
});

describe("the input controller over BridgePort", () => {
	const action = (intent: MotorIntent, ms: number): AcceptedAction => ({
		id: mintId<"Action">("act", ++n),
		fence: fence(1),
		basedOn: observationId("o1"),
		validUntil: instant(systemClock.now() + ms),
		intent,
	});

	async function rig(bridge: FakeBridge) {
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("caps");
		const frame = (await port.newestFrame()).unwrap("frame");
		const events: EventBody[] = [];
		const input = new InputController({ port, clock: systemClock, session: SESSION, emit: async (body) => void events.push(body), frameRefOf: () => frame?.ref ?? null });
		(await input.start()).unwrap("start");

		const outcome = async (id: string): Promise<ActionOutcome | undefined> => {
			for (let i = 0; i < 100; i++) {
				const found = events.find((e) => e.kind === "action" && e.state.kind === "terminal" && e.state.id === id);

				if (found?.kind === "action" && found.state.kind === "terminal") return found.state.outcome;
				await Bun.sleep(20);
			}

			return undefined;
		};

		return { input, outcome, events };
	}

	test("a walk is sent as bounded leases and ends expired; nothing is held after it", async () => {
		const bridge = new FakeBridge();
		const { input, outcome } = await rig(bridge);
		const walk = action({ kind: "keys", keys: ["forward"] }, 500);
		await input.replace(walk);
		expect(await outcome(walk.id)).toEqual({ kind: "expired" });
		const holds = bridge.inputs.filter((b) => b.hold !== undefined);
		expect(holds.length).toBeGreaterThan(1);
		expect(holds.map((b) => b.measure === true)).toEqual(holds.map((_, i) => i === 0));
		// 251: the mod and local clocks each count whole milliseconds, so a sample can be one off.
		expect(holds.every((b) => b.hold_ms !== undefined && b.hold_ms <= 251)).toBe(true);
		bridge.stop();
	});

	test("a stop fences the mod's control session, which lets go of the keys", async () => {
		const bridge = new FakeBridge();
		const { input } = await rig(bridge);
		const walk = action({ kind: "keys", keys: ["forward"] }, 1000);
		await input.replace(walk);
		expect(bridge.held).toEqual(["forward"]);
		await input.stop(fence(2), "operator-stop");
		expect(bridge.paths).toContain("/control/stop");
		expect(bridge.held).toEqual([]);
		bridge.stop();
	});
});

describe("live pixels and the mod's screen", () => {
	test("empty slots from the open menu stay slots, with nothing in them", () => {
		const screen = parseModScreen({
			screen: "inventory",
			title: "Crafting",
			slots: [
				{ index: 9, name: "oak_log", count: 1 },
				{ index: 36, count: 0 },
			],
		}).unwrap("inventory");

		expect(screen.slots).toEqual([
			{ slot: 9, place: null, item: "oak_log", count: 1, tooltip: null },
			{ slot: 36, place: null, item: null, count: 0, tooltip: null },
		]);
	});

	test("the mod's player menu while crafting: every slot has its group and index there, and the carried stack comes along", () => {
		const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../../mod/src/test/resources/screen-inventory-crafting.json"), "utf8"));
		const screen = parseModScreen(fixture).unwrap("fixture");
		const at = (group: string, index: number) => screen.slots.find((s) => s.place?.group === group && s.place.index === index);

		expect(screen.slots).toHaveLength(46);
		expect(screen.slots.every((s) => s.place !== null)).toBe(true);
		expect(at("crafting", 0)).toMatchObject({ slot: 1, item: "oak_log", count: 1 });
		expect(at("result", 0)).toMatchObject({ slot: 0, item: "oak_planks", count: 4 });
		expect(at("hotbar", 8)).toMatchObject({ slot: 44, item: null });
		expect(screen.carried).toEqual({ item: "oak_log", count: 1 });
		expect(parseModScreen({ ...fixture, screen: "world", title: undefined, slots: undefined }).unwrap("world").carried).toBeNull();
	});

	test("the mod's screen keys map to the agent's: world is game, furnace a container, and an absent HUD is null", () => {
		expect(parseModScreen({ screen: "world", hud: { health: 18, hunger: 20 } }).unwrap("world")).toEqual({
			kind: "game",
			title: null,
			hud: { health: 18, hunger: 20, armor: 0, air: null, xpLevel: 0 },
			hotbar: null,
			slots: [],
			carried: null,
			effects: null,
			inventory: null,
			sky: null,
			weather: null,
		});
		expect(
			parseModScreen({
				screen: "world",
				effects: [{ name: "Speed", level: 2 }],
				inventory: [{ group: "armor", group_index: 3, name: "Iron Helmet", count: 1 }],
				sky: "dusk",
				weather: "rain",
			}).unwrap("world"),
		).toMatchObject({ effects: [{ name: "Speed", level: 2 }], inventory: [{ group: "armor", index: 3, item: { name: "Iron Helmet", count: 1 } }], sky: "dusk", weather: "rain" });
		expect(parseModScreen({ screen: "furnace", title: "furnace" }).unwrap("furnace")).toMatchObject({ kind: "container", hud: null });
		expect(parseModScreen({ screen: "pause" }).unwrap("pause").kind).toBe("menu");
		expect(parseModScreen({ screen: "world", hud: { health: 99, hunger: 20 } }).isErr()).toBe(true);
		expect(parseModScreen({ kind: "game" }).isErr()).toBe(true);
	});

	test("the mod's hotbar comes through with its nine stacks, durability only where the bar is drawn, and only where the hotbar is drawn", () => {
		const slots: JsonValue[] = [{ name: "stone_pickaxe", count: 1, durability: 0.62 }, { name: "cobblestone", count: 12 }, ...Array.from({ length: 7 }, () => null)];
		const hotbar = { selected: 1, slots };

		const inWorld: unknown = parseModScreen({ screen: "world", hotbar }).unwrap("world").hotbar;
		const inChat: unknown = parseModScreen({ screen: "chat", title: "Chat", hotbar }).unwrap("chat").hotbar;

		expect(inWorld).toEqual({
			selected: 1,
			slots: [{ name: "stone_pickaxe", count: 1, durability: 0.62 }, { name: "cobblestone", count: 12, durability: null }, ...Array.from({ length: 7 }, () => null)],
		});
		expect(inChat).toEqual(inWorld);
		expect(parseModScreen({ screen: "inventory", title: "Inventory", hotbar }).isErr()).toBe(true);
		expect(parseModScreen({ screen: "world", hotbar: { selected: 9, slots } }).isErr()).toBe(true);
		expect(parseModScreen({ screen: "world", hotbar: { selected: 0, slots: slots.slice(1) } }).isErr()).toBe(true);
		expect(
			parseModScreen({ screen: "world", hotbar: { selected: 0, slots: [{ name: "Diamond Sword", count: 1, enchantments: ["Sharpness V"] }, ...slots.slice(1)] } }).unwrap("extra").hotbar?.slots[0],
		).toEqual({
			name: "Diamond Sword",
			count: 1,
			durability: null,
		});
	});
});

describe("subtitles over the current bridge", () => {
	test("a run without the read never asks the mod and has none; with it, a read gives the changes after the cursor with their cues and says where the buffer starts", async () => {
		const bridge = new FakeBridge();
		bridge.captions.draw([{ text: "Zombie groans", cue: "left" }]);
		expect((await portOf(bridge).readSubtitles(0)).unwrap("off")).toBeNull();
		expect(bridge.paths).not.toContain("/subtitles");
		const port = portOf(bridge, 150, { subtitles: true });

		for (let i = 1; i <= 6; i++) bridge.captions.draw([{ text: "Water flows", cue: i % 2 === 0 ? "right" : undefined }]);
		const read = (await port.readSubtitles(3)).unwrap("read");
		expect(read).toMatchObject({ boot: bridge.captions.boot, oldest: 3, newest: 7 });
		expect(read?.events.map(({ seq, rows }) => [seq, rows[0]?.cue])).toEqual([
			[4, undefined],
			[5, "right"],
			[6, undefined],
			[7, "right"],
		]);
		bridge.stop();
	});

	test("an answer with an extra key or a row past the bound is an error", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge, 150, { subtitles: true });
		bridge.captions.draw(Array.from({ length: 9 }, (_, i) => ({ text: `row ${i}` })));
		expect((await port.readSubtitles(0)).isErr()).toBe(true);
		bridge.stop();
	});
});

describe("game events over the current bridge", () => {
	test("a read gives the events after the cursor with their fields, and says where the buffer starts", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		bridge.modEvents.happen({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "ahead" } });
		bridge.modEvents.happen({ kind: "hurt", cause: "fall", amount: 4 });
		bridge.modEvents.happen({ kind: "whisper", from: "Alex", to: "lamo_a", text: "hi", own: false });
		bridge.modEvents.happen({ kind: "disconnected", reason: "Timed out", rejoining: true });
		bridge.modEvents.happen({ kind: "reconnected", attempts: 2 });
		const read = (await port.readGameEvents(1)).unwrap("read");

		expect(read).toMatchObject({ boot: bridge.modEvents.boot, oldest: 1, newest: 5 });
		expect(read.events.map(({ seq, event }) => [seq, event.kind])).toEqual([
			[2, "hurt"],
			[3, "whisper"],
			[4, "disconnected"],
			[5, "reconnected"],
		]);
		expect(read.events[0]?.event).toEqual({ kind: "hurt", cause: "fall", amount: 4 });
		bridge.stop();
	});

	test("an event with an unknown cause or an extra key is an error", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		// @ts-expect-error a cause the mod does not have
		bridge.modEvents.happen({ kind: "hurt", cause: "boredom", amount: 1 });
		expect((await port.readGameEvents(0)).isErr()).toBe(true);
		bridge.stop();
	});
});

describe("chat over the current bridge", () => {
	const send = (n: number): ChatSendId => chatSendId(`say-${n}`);

	test("a read returns the held arrivals after the cursor, oldest first, with the boot and where the buffer starts; reading removes nothing", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		bridge.chat.arrive("alex", "hello");
		bridge.chat.arrive(null, "alex was slain by a zombie");
		bridge.chat.arrive("alex", "hello");
		const all = (await port.readChat(0)).unwrap("read");
		expect(all).toMatchObject({ boot: bridge.chat.boot, oldest: 1, newest: 3 });
		expect(all.events.map((e): unknown[] => [e.seq, e.sender, e.own, e.text])).toEqual([
			[1, "alex", false, "hello"],
			[2, null, false, "alex was slain by a zombie"],
			[3, "alex", false, "hello"],
		]);
		expect((await port.readChat(0)).unwrap("again")).toEqual(all);
		expect((await port.readChat(2)).unwrap("tail").events.map((e) => e.seq)).toEqual([3]);
		expect((await port.readChat(3)).unwrap("none").events).toEqual([]);
		bridge.stop();
	});

	test("a buffer that dropped arrivals says so: its oldest number is past the cursor", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);

		for (let i = 1; i <= 8; i++) bridge.chat.arrive("alex", `m${i}`);
		const read = (await port.readChat(2)).unwrap("read");
		expect(read.oldest).toBe(4);
		expect(read.events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
		bridge.stop();
	});

	test("a send is said once per id, and a repeat after a lost answer says nothing again and is answered like the first", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge, 150);
		bridge.chatMode = "drop-send";
		const lost = await port.sendChat(send(1), "on my way");
		expect(lost.isErr()).toBe(true);
		bridge.chatMode = "ok";
		(await port.sendChat(send(1), "on my way")).unwrap("retry");
		(await port.sendChat(send(2), "on my way")).unwrap("new id");
		expect(bridge.chat.sent.map((m): unknown[] => [m.id, m.text])).toEqual([
			["say-1", "on my way"],
			["say-2", "on my way"],
		]);
		const echoes = (await port.readChat(0)).unwrap("read").events;
		expect(echoes.map((e): unknown[] => [e.own, e.text])).toEqual([
			[true, "on my way"],
			[true, "on my way"],
		]);
		bridge.stop();
	});

	test("a refused read or send, and an answer in the wrong shape, are errors that name the cause and change nothing", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		bridge.chatMode = 409;
		expect((await port.sendChat(send(1), "hi")).isErr()).toBe(true);
		expect((await port.readChat(0)).isErr()).toBe(true);
		bridge.chatMode = 500;
		const failed = await port.sendChat(send(1), "hi");
		expect(failed.isErr() && failed.error.message).toContain("500");
		bridge.chatMode = "garbage";
		expect((await port.readChat(0)).isErr()).toBe(true);
		expect((await port.sendChat(send(1), "hi")).isErr()).toBe(true);
		expect(bridge.chat.sent).toEqual([]);
		bridge.stop();
	});
});
