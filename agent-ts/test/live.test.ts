import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import fc from "fast-check";
import { systemClock } from "../src/clock.ts";
import type { AcceptedAction, ActionOutcome, ClickTarget, EventBody, MotorIntent } from "../src/domain.ts";
import { bootId, bridgeInstant, type ChatSendId, chatSendId, commandId, fence, instant, mintId, observationId, sessionId, text } from "../src/ids.ts";
import { FrameStore } from "../src/frames.ts";
import { InputController } from "../src/input-controller.ts";
import type { Ahead, GridFrom, HeightGrid } from "../src/height-grid.ts";
import { BridgePort, type InputBody, type PngLevel, type ReadRefusal } from "../src/live/bridge-port.ts";
import { DRIVE_CHOICES } from "../src/policy/policy.ts";
import { ScriptedGui, ScriptedMovement, ScriptedReview } from "../src/policy/scripted.ts";
import { AgentRuntime } from "../src/runtime.ts";
import { readStanding } from "../src/standing.ts";
import { hourGuiScript, hourMovementScript } from "../src/sim/hour-script.ts";
import { SimChat } from "../src/sim/sim-chat.ts";
import { parseModScreen } from "../src/live/mod-screen.ts";
import { lumaGrid, pixelAnalyzer } from "../src/live/pixels.ts";
import type { BridgeInput, ControlSession, SubmitCommand } from "../src/port.ts";
import { renderScreenState, unreportedScreen } from "../src/screen.ts";
import type { Span } from "../src/trace.ts";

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
};

type Mode = "ok" | "slow" | "500" | "400" | "429" | "drop";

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
 * The current lamo bridge as mod/README.md describes it, over real HTTP: `/health`, `/frame`, `/input` and, when asked, `/screen`,
 * `/height-grid`, `/crosshair` and `/entities`. `POST /input` queues and numbers the request; the client tick drains the queue later, and
 * `GET /input` says how far it got.
 */
class FakeBridge {
	readonly inputs: InputBody[] = [];
	/** How many inputs the mod has queued: the number of the newest. */
	accepted = 0;
	/** The number of the newest input the mod's tick has applied, and when (the mod's epoch milliseconds). */
	appliedSeq = 0;
	private appliedAt = 0;
	/** While true the client tick does not run, so nothing is drained until `drain`. Otherwise a tick runs before every answer. */
	holdQueue = false;
	/** Every path asked for, in order. */
	readonly paths: string[] = [];
	/** The `level` query of every `/frame` request, in order. */
	readonly frameLevels: (string | null)[] = [];
	mode: Mode = "ok";
	screen: object | null = null;
	readonly height = new ReadEndpoint();
	readonly crosshair = new ReadEndpoint();
	readonly entities = new ReadEndpoint();
	private readonly reads = new Map([
		["/height-grid", this.height],
		["/crosshair", this.crosshair],
		["/entities", this.entities],
	]);
	frameStatus = 200;
	/** The `X-Screen-Id` of every frame; null for an older mod that sends none. */
	screenId: number | null = null;
	/** The `Server-Timing` header of every frame and input answer, and with it the input's `X-Received-At-Ms`; null for a mod that sends neither. */
	serverTiming: string | null = null;
	/** Whether `GET /input` says when the newest applied input was received, as a mod with timing does. */
	receiptTimes = true;
	/** When the mod received each input, by its number. */
	private readonly receivedAt = new Map<number, number>();
	/** The numbers the client tick refused (a click on a screen that was gone), as `GET /input` lists them; null for an older mod that lists none. */
	refusedSeqs: number[] | null = null;
	/** The game client's chat, which the fake serves at `/chat` as the mod does. */
	readonly chat = new SimChat({ salt: "fake", capacity: 5 });
	/** What the chat endpoint answers instead of its usual answer: a status, or `drop` to take the request and never answer. */
	chatMode: "ok" | 409 | 500 | "garbage" | "drop-send" = "ok";
	private readonly server: ReturnType<typeof Bun.serve>;

	/** The mod's epoch milliseconds. A test that needs exact times replaces it. */
	wall = (): number => Date.now();

	/** Binds 127.0.0.1 itself, not every address: another program's listener on the same loopback port would otherwise answer in its place. */
	constructor(port = 0) {
		this.server = Bun.serve({ hostname: "127.0.0.1", port, fetch: (request) => this.handle(request) });
	}

	get url(): string {
		return `http://127.0.0.1:${this.server.port}`;
	}

	private async handle(request: Request): Promise<Response> {
		if (request.headers.get("Authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
		const path = new URL(request.url).pathname;
		this.paths.push(path);

		if (path === "/health") return Response.json({ ok: true });

		const read = this.reads.get(path);

		if (read !== undefined) return read.answer(request);

		if (path === "/screen") return this.screen === null ? new Response("not found", { status: 404 }) : Response.json(this.screen);

		if (path === "/frame") {
			this.frameLevels.push(new URL(request.url).searchParams.get("level"));

			return this.frameResponse();
		}

		if (path === "/chat") return this.handleChat(request);

		if (path !== "/input") return new Response("", { status: 404 });

		if (request.method === "GET") {
			if (!this.holdQueue) this.drain();

			const answer = { applied_seq: this.appliedSeq, applied_at_ms: this.appliedAt, now_ms: this.wall() };

			const timed = this.receiptTimes ? { ...answer, received_at_ms: this.receivedAt.get(this.appliedSeq) ?? 0 } : answer;

			return Response.json(this.refusedSeqs === null ? timed : { ...timed, refused_seqs: this.refusedSeqs.filter((seq) => seq <= this.appliedSeq) });
		}

		// SAFETY: the tests send only bodies the port built from InputBody.
		const body = (await request.json()) as InputBody;
		this.inputs.push(body);

		switch (this.mode) {
			case "ok": {
				const seq = ++this.accepted;
				this.receivedAt.set(seq, this.wall());

				return Response.json({ ok: true, seq }, { status: 202, headers: this.serverTiming === null ? {} : { "Server-Timing": this.serverTiming, "X-Received-At-Ms": String(this.receivedAt.get(seq)) } });
			}

			case "slow": {
				const seq = ++this.accepted;
				await Bun.sleep(400);

				return Response.json({ ok: true, seq }, { status: 202 });
			}

			case "drop":
				this.accepted += 1;

				return new Promise<Response>(() => undefined);
			default:
				return new Response("", { status: Number(this.mode) });
		}
	}

	private frameResponse(): Response {
		if (this.frameStatus !== 200) return new Response("", { status: this.frameStatus });
		const headers = new Headers({ "X-Frame-Id": "7", "X-Age-Ms": "12", "X-Captured-At-Ms": String(this.wall() - 12) });

		if (this.screenId !== null) headers.set("X-Screen-Id", String(this.screenId));

		if (this.serverTiming !== null) headers.set("Server-Timing", this.serverTiming);

		return new Response(FRAME, { headers });
	}

	/** The client tick: applies the queued inputs up to `upTo`, oldest first. */
	drain(upTo = this.accepted): void {
		const through = Math.min(upTo, this.accepted);

		if (through <= this.appliedSeq) return;
		this.appliedSeq = through;
		this.appliedAt = this.wall();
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

	stop(): void {
		void this.server.stop(true);
	}
}

type Reads = { heightGrid?: boolean; gridNames?: boolean; gridAhead?: Ahead; gridFrom?: GridFrom; onRefusedRead?: (refusal: ReadRefusal) => void; crosshair?: boolean; entities?: boolean; pngLevel?: PngLevel };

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

	test("a 202 is admitted; once the mod has drained it, status shows it applied, and the hold went out with hold_ms", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		const sent = command(port, control, { kind: "hold", keys: ["forward"] });
		const receipt = (await port.submit(sent)).unwrap("submit");
		expect(receipt).toMatchObject({ result: "admitted", duplicate: false });
		const status = (await port.status(control.id)).unwrap("status");
		expect(status.commands.find((c) => c.commandId === sent.commandId)).toMatchObject({ state: "applied" });
		expect(status.held).toEqual(["forward"]);
		expect(bridge.inputs.at(-1)).toMatchObject({ hold: ["forward"], release: [] });
		expect(bridge.inputs.at(-1)?.hold_ms).toBeGreaterThan(200);
		expect((await port.submit(sent)).unwrap("again")).toMatchObject({ result: "admitted", duplicate: true });
		expect(bridge.inputs.filter((b) => b.hold !== undefined)).toHaveLength(1);
		bridge.stop();
	});

	test("a 202 is queued: status says queued and nothing is held or released until the mod's drain covers it, then applied at the mod's time", async () => {
		const bridge = new FakeBridge();
		bridge.holdQueue = true;
		const { port, control } = await opened(bridge);
		const sent = command(port, control, { kind: "hold", keys: ["forward"] }, 2000);
		expect((await port.submit(sent)).unwrap("submit")).toMatchObject({ result: "admitted" });
		const before = (await port.status(control.id)).unwrap("status before the drain");
		expect(before.commands.find((c) => c.commandId === sent.commandId)).toEqual({ commandId: sent.commandId, state: "queued" });
		expect(before.held).toEqual([]);
		bridge.drain();
		const after = (await port.status(control.id)).unwrap("status after the drain");
		const applied = after.commands.find((c) => c.commandId === sent.commandId);
		expect(applied).toMatchObject({ state: "applied" });
		expect(applied?.appliedAt).toBeLessThanOrEqual(systemClock.now());
		expect(applied?.appliedAt).toBeGreaterThan(systemClock.now() - 2000);
		expect(after.held).toEqual(["forward"]);
		bridge.stop();
	});

	test("a release is reported released only when the mod has applied it, at the time the mod applied it", async () => {
		const MOD_EPOCH = 1_700_000_000_000;
		let now = systemClock.now();
		const bridge = new FakeBridge();
		bridge.holdQueue = true;
		bridge.wall = () => MOD_EPOCH + now;
		const port = new BridgePort({ baseUrl: bridge.url, token: TOKEN, clock: { now: () => now, sleep: systemClock.sleep }, timeoutMs: 150, sendChatTimeoutMs: 150 });
		(await port.capabilities()).unwrap("capabilities");
		const control = (await port.acquire(SESSION)).unwrap("acquire");
		(await port.submit(command(port, control, { kind: "hold", keys: ["forward"] }, 4000))).unwrap("hold");
		now += 100;
		bridge.drain();
		const heldAt = now;
		now += 30;
		const holding = (await port.status(control.id)).unwrap("held");
		expect(holding.held).toEqual(["forward"]);
		(await port.revoke(control.id, control.generation + 1)).unwrap("revoke");
		now += 200;
		const queued = (await port.status(control.id)).unwrap("queued release");
		expect(queued.held).toEqual(["forward"]);
		expect(queued.releasedAt).toBe(holding.releasedAt);
		expect(holding.releasedAt).toBe(bridgeInstant(heldAt));
		now += 150;
		bridge.drain();
		const releasedAt = now;
		now += 30;
		const released = (await port.status(control.id)).unwrap("applied release");
		expect(released.held).toEqual([]);
		expect(released.releasedAt).toBe(bridgeInstant(releasedAt));
		bridge.stop();
	});

	test("the port calls a command applied exactly when the mod's applied number covers it", () =>
		hegel.testAsync(async (tc) => {
			const bridge = new FakeBridge();
			bridge.holdQueue = true;

			try {
				const { port, control } = await opened(bridge, 5000);
				const numbered: { id: string; seq: number }[] = [];

				for (const step of tc.draw(gs.arrays(gs.sampledFrom(["hold", "look", "tap", "release", "drain-some", "drain-all"] as const), { maxSize: 10 }))) {
					if (step === "drain-some") bridge.drain(tc.draw(gs.integers({ minValue: 0, maxValue: bridge.accepted })));
					else if (step === "drain-all") bridge.drain();
					else {
						const input: BridgeInput = step === "hold" ? { kind: "hold", keys: ["forward"] } : step === "look" ? { kind: "look", yaw: 5, pitch: 0, overMs: 0 } : step === "tap" ? { kind: "tap", key: "inventory" } : { kind: "release" };
						const sent = command(port, control, input, 5000);
						(await port.submit(sent)).unwrap("submit");
						numbered.push({ id: sent.commandId, seq: bridge.accepted });
					}

					const { commands } = (await port.status(control.id)).unwrap("status");

					for (const { id, seq } of numbered) expect(commands.find((c) => c.commandId === id)?.state).toBe(seq <= bridge.appliedSeq ? "applied" : "queued");
				}
			} finally {
				bridge.stop();
			}
		}));

	test("every hold carries hold_ms within the mod's 1..5000 and never past its deadline", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 2, max: 20_000 }), fc.subarray(["forward", "back", "left", "right", "jump", "sneak"] as const, { minLength: 1 }), async (lease, keys) => {
				const receipt = (await port.submit(command(port, control, { kind: "hold", keys }, lease))).unwrap("submit");
				const body = bridge.inputs.at(-1)!;

				if (receipt.result === "rejected") return receipt.reason === "expired";

				return body.hold_ms !== undefined && body.hold_ms >= 1 && body.hold_ms <= 5000 && body.hold_ms <= lease;
			}),
			{ numRuns: 60 },
		);
		expect(bridge.inputs.filter((b) => b.hold !== undefined).every((b) => b.hold_ms !== undefined)).toBe(true);
		bridge.stop();
	});

	test("a timeout leaves the outcome unknown; a hold may be sent again, a tap is never sent twice", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		bridge.mode = "slow";
		const tap = command(port, control, { kind: "tap", key: "inventory" }, 1000);
		expect((await port.submit(tap)).isErr()).toBe(true);
		const taps = bridge.inputs.filter((b) => b.tap !== undefined).length;
		bridge.mode = "ok";
		const again = await port.submit(tap);
		expect(again.isErr() && again.error.message).toContain("not sent again");
		expect(bridge.inputs.filter((b) => b.tap !== undefined)).toHaveLength(taps);
		bridge.mode = "drop";
		const holdCommand = command(port, control, { kind: "hold", keys: ["forward"] }, 1000);
		expect((await port.submit(holdCommand)).isErr()).toBe(true);
		bridge.mode = "ok";
		expect((await port.submit(holdCommand)).unwrap("resent")).toMatchObject({ result: "admitted" });
		bridge.stop();
	});

	test("a 5xx is unknown, a 400 is refused as unsupported, a 429 is a full queue, and a click whose frame is unknown is refused without a request", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		bridge.mode = "500";
		expect((await port.submit(command(port, control, { kind: "release" }))).isErr()).toBe(true);
		bridge.mode = "400";
		expect((await port.submit(command(port, control, { kind: "look", yaw: 15, pitch: 0, overMs: 0 }))).unwrap("400")).toMatchObject({ result: "rejected", reason: "unsupported" });
		bridge.mode = "429";
		expect((await port.submit(command(port, control, { kind: "tap", key: "hotbar-2" }))).unwrap("429")).toMatchObject({ result: "rejected", reason: "queue-full" });
		bridge.mode = "ok";
		const sentBefore = bridge.inputs.length;
		expect((await port.submit(command(port, control, { kind: "click", at: { x: 0.5, y: 0.5 }, button: "left", modifier: "none" }))).unwrap("click")).toMatchObject({ result: "rejected", reason: "unsupported" });
		expect(bridge.inputs).toHaveLength(sentBefore);
		bridge.stop();
	});

	test("a revoke sends release_all and fences the old generation, even when the release is lost", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		(await port.submit(command(port, control, { kind: "hold", keys: ["forward"] }, 1000))).unwrap("hold");
		const stop = (await port.revoke(control.id, control.generation + 1)).unwrap("revoke");
		expect(stop.generation).toBe(control.generation + 1);
		expect(bridge.inputs.at(-1)).toEqual({ release_all: true });
		expect((await port.status(control.id)).unwrap("status").held).toEqual([]);
		expect((await port.submit(command(port, control, { kind: "hold", keys: ["forward"] }))).unwrap("stale")).toMatchObject({ result: "rejected", reason: "stale-generation" });
		bridge.mode = "drop";
		const lost = (await port.revoke(control.id, stop.generation + 1)).unwrap("revoke while the bridge is silent");
		expect(lost.generation).toBe(stop.generation + 1);
		bridge.stop();
	});

	test("a hold replaces the held set: keys no longer held are released in the same request", async () => {
		const bridge = new FakeBridge();
		const { port, control } = await opened(bridge);
		(await port.submit(command(port, control, { kind: "hold", keys: ["forward", "jump"] }))).unwrap("first");
		(await port.submit(command(port, control, { kind: "hold", keys: ["left"] }))).unwrap("second");
		expect(bridge.inputs.at(-1)).toMatchObject({ hold: ["left"], release: ["forward", "jump"] });
		bridge.stop();
	});

	test("without GET /screen the frames carry no screen, and the agent is told the screen and HUD are not reported", async () => {
		const bridge = new FakeBridge();
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(false);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame).toMatchObject({ ref: { seq: 7 }, screenId: null, ageMsAtFetch: 12, screen: null });
		bridge.screenId = 4;
		expect((await port.newestFrame()).unwrap("numbered frame")).toMatchObject({ screenId: 4 });
		expect(renderScreenState(unreportedScreen())).toContain("does not report the screen");
		bridge.frameStatus = 503;
		expect((await port.newestFrame()).unwrap("503")).toBeNull();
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

	test("with GET /screen the mod's screen state comes with every frame, in the agent's closed shape", async () => {
		const bridge = new FakeBridge();
		bridge.screen = { screen: "inventory", title: "Inventory", slots: [{ index: 3, name: "Oak Log", count: 4 }], x: 12 };
		const port = portOf(bridge);
		expect((await port.capabilities()).unwrap("caps").screenReported).toBe(true);
		const frame = (await port.newestFrame()).unwrap("frame");
		expect(frame?.screen).toEqual({ kind: "inventory", title: "Inventory", hud: null, slots: [{ slot: 3, place: null, item: "Oak Log", count: 4, tooltip: null }], carried: null });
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
		const wide = (width: number) => ({ turn: MOD_GRID.turn, rows: MOD_GRID.rows.map((row) => Array.from({ length: width }, (_, i) => row[i % row.length] ?? "?")) });
		const wideNamed = (width: number) => ({ ...wide(width), names: MOD_GRID.rows.map(() => Array.from({ length: width }, () => "Grass Block")) });

		const bridge = new FakeBridge();
		bridge.height.body = wide(8);
		const port = portOf(bridge, 150, { heightGrid: true, gridAhead: 8 });
		expect((await port.newestFrame()).unwrap("ahead 8")?.heightGrid).toEqual(wide(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&ahead=8");
		bridge.height.body = wideNamed(8);
		expect((await portOf(bridge, 150, { heightGrid: true, gridNames: true, gridAhead: 8 }).newestFrame()).unwrap("names, ahead 8")?.heightGrid).toEqual(wideNamed(8));
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1&ahead=8");
		bridge.height.body = MOD_GRID;

		for (const reads of [{ heightGrid: true }, { heightGrid: true, gridAhead: 5 as const }]) {
			expect((await portOf(bridge, 150, reads).newestFrame()).unwrap("no ahead")?.heightGrid).toEqual(MOD_GRID);
			expect(bridge.height.queries.at(-1)).toBe("?frame=7");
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
			for (const ahead of [5, 10] as const) for (const names of [false, true]) {
				const rows = MOD_GRID.rows.map((row) => ["?", ...Array.from({ length: ahead }, (_, j) => row[j % row.length] ?? "?")]);
				const own: HeightGrid = { turn: MOD_GRID.turn, rows, from: 0 };

				if (names) own.names = rows.map((row) => row.map(() => "Stone"));
				bridge.height.body = own;
				const port = portOf(bridge, 150, { heightGrid: true, gridNames: names, gridAhead: ahead, gridFrom: 0 });
				expect((await port.newestFrame()).unwrap("own frame")?.heightGrid).toEqual(own);
				expect(bridge.height.queries.at(-1)).toBe(`?frame=7${names ? "&names=1" : ""}${ahead === 10 ? "&ahead=10" : ""}&from=0`);
				bridge.height.frame = "6";
				expect((await port.newestFrame()).unwrap("wrong frame")?.heightGrid).toBeNull();
				bridge.height.frame = null;
			}

			bridge.height.body = MOD_GRID;

			for (const gridFrom of [undefined, 1] as const) {
				expect((await portOf(bridge, 150, { heightGrid: true, gridFrom }).newestFrame()).unwrap("default frame")?.heightGrid).toEqual(MOD_GRID);
				expect(bridge.height.queries.at(-1)).toBe("?frame=7");
			}

			bridge.height.refuses = "from";
			const refusals: ReadRefusal[] = [];
			const port = portOf(bridge, 150, { heightGrid: true, gridFrom: 0, onRefusedRead: (r) => refusals.push(r) });
			await port.newestFrame();
			const count = bridge.height.queries.length;
			await port.newestFrame();
			expect(bridge.height.queries).toHaveLength(count);
			expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=7&from=0", status: 400 }]);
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
		expect(refusals).toEqual([{ path: "/height-grid", query: "?frame=0&ahead=8", status: 400 }]);
		expect(bridge.height.queries).toEqual(["?frame=0&ahead=8"]);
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
		const named = { ...MOD_GRID, names: MOD_GRID.rows.map((row) => row.map((_, i) => (i < 2 ? "Grass Block" : null))) };
		const bridge = new FakeBridge();
		bridge.height.body = MOD_GRID;
		expect((await portOf(bridge, 150, { heightGrid: true }).newestFrame()).unwrap("names off")?.heightGrid).toEqual(MOD_GRID);
		expect(bridge.height.queries).toEqual(["?frame=7"]);
		bridge.height.body = named;
		expect((await portOf(bridge, 150, { heightGrid: true }).newestFrame()).unwrap("names sent unasked")?.heightGrid).toBeNull();
		const port = portOf(bridge, 150, { heightGrid: true, gridNames: true });
		expect((await port.newestFrame()).unwrap("names on")?.heightGrid).toEqual(named);
		expect(bridge.height.queries.at(-1)).toBe("?frame=7&names=1");
		bridge.height.body = MOD_GRID;
		expect((await port.newestFrame()).unwrap("names missing")?.heightGrid).toBeNull();
		bridge.stop();
	});

	describe.each([
		{ switch: "crosshair", path: "/crosshair", body: { name: "Stone", blocks: 4 }, parsed: { kind: "target", name: "Stone", blocks: 4 } },
		{ switch: "entities", path: "/entities", body: { entities: [{ kind: "Zombie", across: "left", height: "middle", blocks: 6 }] }, parsed: [{ kind: "Zombie", across: "left", height: "middle", blocks: 6 }] },
	] as const)("the --$switch switch", (read) => {
		const endpoint = (bridge: FakeBridge) => (read.switch === "crosshair" ? bridge.crosshair : bridge.entities);

		test("off: its path is never asked, even when the mod serves it, and frames carry none", async () => {
			const bridge = new FakeBridge();
			endpoint(bridge).body = read.body;
			const port = portOf(bridge, 150, { heightGrid: true, crosshair: read.switch !== "crosshair", entities: read.switch !== "entities" });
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
			mod.body = read.switch === "crosshair" ? { name: "x=10 y=64" } : { entities: [{ kind: "10 64 -3", across: "left", height: "low" }] };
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

describe("timing spans from BridgePort", () => {
	test("a frame fetch and an input post each write one span, with the bridge's own times from its Server-Timing header", async () => {
		const bridge = new FakeBridge();
		bridge.serverTiming = "encode;dur=8.4, serve;dur=9.1";
		const spans: Span[] = [];
		const port = new BridgePort({ baseUrl: bridge.url, token: TOKEN, clock: systemClock, trace: { now: () => performance.now(), write: (span) => spans.push(span) } });
		const control = (await port.acquire(SESSION)).unwrap("acquire");
		const frame = (await port.newestFrame()).unwrap("frame");
		let wall = 5_000;
		bridge.wall = () => wall;
		bridge.holdQueue = true;
		const sent = command(port, control, { kind: "look", yaw: 10, pitch: 0, overMs: 0 }, 1000);
		(await port.submit(sent)).unwrap("submit");
		wall = 5_040;
		bridge.drain();
		(await port.status(control.id)).unwrap("status");
		(await port.status(control.id)).unwrap("status again");
		bridge.stop();

		expect(spans.map((s) => s.span)).toEqual(["input", "frame", "input", "tick"]);
		const [release, fetched, look, tick] = spans;
		expect(release).toMatchObject({ kind: "release", command: null, seq: 1, status: 202, bridge: { encode: 8.4, serve: 9.1 } });
		expect(tick).toMatchObject({ seq: 2, ms: 40 });
		expect(fetched).toMatchObject({ frame: frame?.ref.seq, status: 200, bytes: FRAME.length, age_ms: 12, bridge: { encode: 8.4, serve: 9.1 } });
		expect(look).toMatchObject({ kind: "look", command: sent.commandId, seq: 2, status: 202, received_at_ms: 5_000 });

		if (fetched?.span !== "frame") throw new Error("the second span is the frame's");
		expect(fetched.headers_ms).not.toBeNull();
		expect(fetched.headers_ms!).toBeLessThanOrEqual(fetched.body_ms!);
		expect(fetched.body_ms!).toBeLessThanOrEqual(fetched.ms);
	});

	test("a mod that sends no timing gives input spans without a receipt time and no tick span", async () => {
		const bridge = new FakeBridge();
		bridge.receiptTimes = false;
		const spans: Span[] = [];
		const port = new BridgePort({ baseUrl: bridge.url, token: TOKEN, clock: systemClock, trace: { now: () => performance.now(), write: (span) => spans.push(span) } });
		const control = (await port.acquire(SESSION)).unwrap("acquire");
		(await port.submit(command(port, control, { kind: "look", yaw: 10, pitch: 0, overMs: 0 }, 1000))).unwrap("submit");
		(await port.status(control.id)).unwrap("status");
		bridge.stop();

		expect(spans.map((s) => s.span)).toEqual(["input", "input"]);
		expect(spans.map((s) => (s.span === "input" ? [s.received_at_ms, s.bridge] : null))).toEqual([
			[null, null],
			[null, null],
		]);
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
				const at = { x: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })), y: tc.draw(gs.floats({ minValue: 0, maxValue: 1, allowNan: false, allowInfinity: false })) };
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
		expect((await port.status(control.id)).unwrap("status").commands.at(-1)).toMatchObject({ state: "rejected" });
		bridge.stop();
	});

	test("a click the mod's tick refused is rejected stale-screen when the tick has passed it, and was never applied", async () => {
		const bridge = new FakeBridge();
		bridge.screenId = 9;
		bridge.refusedSeqs = [];
		bridge.holdQueue = true;
		const { port, control } = await seen(bridge);
		const sent = click(port, control);
		(await port.submit(sent)).unwrap("submit");
		bridge.refusedSeqs.push(bridge.accepted);
		const before = (await port.status(control.id)).unwrap("status before the tick");
		expect(before.commands.find((c) => c.commandId === sent.commandId)).toEqual({ commandId: sent.commandId, state: "queued" });
		bridge.drain();
		const after = (await port.status(control.id)).unwrap("status after the tick").commands.find((c) => c.commandId === sent.commandId);
		expect(after).toMatchObject({ commandId: sent.commandId, state: "rejected", reason: "stale-screen" });
		expect(after?.appliedAt).toBeUndefined();
		bridge.stop();
	});

	test("of the clicks the tick has passed, exactly those it lists as refused are rejected and the rest applied", () =>
		hegel.testAsync(async (tc) => {
			const bridge = new FakeBridge();

			try {
				bridge.screenId = 2;
				bridge.refusedSeqs = [];
				bridge.holdQueue = true;
				const { port, control } = await seen(bridge);
				const sent: { id: string; seq: number; refused: boolean }[] = [];

				for (const refused of tc.draw(gs.arrays(gs.booleans(), { minSize: 1, maxSize: 8 }))) {
					const c = click(port, control);
					(await port.submit(c)).unwrap("submit");
					sent.push({ id: c.commandId, seq: bridge.accepted, refused });

					if (refused) bridge.refusedSeqs.push(bridge.accepted);
				}

				bridge.drain(tc.draw(gs.integers({ minValue: 0, maxValue: bridge.accepted })));
				const { commands } = (await port.status(control.id)).unwrap("status");

				for (const { id, seq, refused } of sent) {
					const state = commands.find((c) => c.commandId === id);
					expect(state?.state).toBe(seq > bridge.appliedSeq ? "queued" : refused ? "rejected" : "applied");

					if (state?.state === "rejected") expect(state.reason).toBe("stale-screen");
				}
			} finally {
				bridge.stop();
			}
		}));

	test("a click whose answer is lost is never sent again", async () => {
		const bridge = new FakeBridge();
		bridge.screenId = 1;
		const { port, control } = await seen(bridge, 150);
		bridge.mode = "slow";
		const sent = click(port, control);
		expect((await port.submit(sent)).isErr()).toBe(true);
		bridge.mode = "ok";
		expect((await port.submit(sent)).isErr()).toBe(true);
		expect(bridge.inputs.filter((b) => b.click !== undefined)).toHaveLength(1);
		bridge.stop();
	});
});

describe("the input controller over BridgePort", () => {
	const action = (intent: MotorIntent, ms: number): AcceptedAction => ({
		id: mintId<"Action">("act", ++n),
		decision: null,
		path: "direct",
		fence: fence(1),
		basedOn: observationId("o1"),
		issuedAt: instant(systemClock.now()),
		validUntil: instant(systemClock.now() + ms),
		proposal: { intent, stopWhen: [], reason: text("test", 20) },
	});

	async function rig(bridge: FakeBridge) {
		const port = portOf(bridge);
		(await port.capabilities()).unwrap("caps");
		const frame = (await port.newestFrame()).unwrap("frame");
		const events: EventBody[] = [];
		const input = new InputController({ port, clock: systemClock, session: SESSION, emit: async (body) => void events.push(body), frameRefOf: () => frame?.ref ?? null, lastChangeAt: () => 0 });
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
		const walk = action({ kind: "move", direction: "forward", gait: "walk", jump: false, duration: 500 }, 500);
		await input.replace(walk, ["hold"]);
		expect(await outcome(walk.id)).toEqual({ kind: "expired" });
		const holds = bridge.inputs.filter((b) => b.hold !== undefined);
		expect(holds.length).toBeGreaterThan(1);
		expect(holds.every((b) => b.hold_ms !== undefined && b.hold_ms <= 250)).toBe(true);
		bridge.stop();
	});

	test("a bridge that stops answering makes the outcome unknown, not applied", async () => {
		const bridge = new FakeBridge();
		const { input, outcome } = await rig(bridge);
		bridge.mode = "drop";
		const tap = action({ kind: "tap", key: "hotbar-1" }, 1000);
		await input.replace(tap, ["pulse"]);
		expect(await outcome(tap.id)).toMatchObject({ kind: "application-unknown" });
		expect(bridge.inputs.filter((b) => b.tap !== undefined)).toHaveLength(1);
		bridge.stop();
	});

	test("a 202 the mod has not drained is not applied: no running state until its tick takes the input, then running follows", async () => {
		const bridge = new FakeBridge();
		bridge.holdQueue = true;
		const { input, outcome, events } = await rig(bridge);
		const tap = action({ kind: "tap", key: "hotbar-1" }, 3000);
		await input.replace(tap, ["pulse"]);
		await Bun.sleep(300);
		expect(bridge.accepted).toBeGreaterThan(0);
		expect(events.some((e) => e.kind === "action" && e.state.kind === "running")).toBe(false);
		bridge.drain();
		expect(await outcome(tap.id)).toEqual({ kind: "expired" });
		const running = events.findIndex((e) => e.kind === "action" && e.state.kind === "running");
		expect(running).toBeGreaterThanOrEqual(0);
		bridge.stop();
	});

	test("an input the mod never drains ends with an unknown outcome, not as applied", async () => {
		const bridge = new FakeBridge();
		bridge.holdQueue = true;
		const { input, outcome, events } = await rig(bridge);
		const tap = action({ kind: "tap", key: "hotbar-1" }, 300);
		await input.replace(tap, ["pulse"]);
		expect(await outcome(tap.id)).toMatchObject({ kind: "application-unknown" });
		expect(events.some((e) => e.kind === "action" && e.state.kind === "running")).toBe(false);
		bridge.stop();
	});

	test("a click on a screen that is gone ends rejected wrong-screen, not expired, and one on the screen still open ends expired", async () => {
		const bridge = new FakeBridge();
		bridge.screenId = 6;
		bridge.refusedSeqs = [];
		bridge.holdQueue = true;
		const { input, outcome } = await rig(bridge);
		const stale = action({ kind: "ui-click", at: { slot: 9 }, button: "left", modifier: "none", screenEvidence: observationId("o1") }, 1500);
		await input.replace(stale, ["pulse"]);
		bridge.refusedSeqs.push(bridge.accepted);
		bridge.drain();
		expect(await outcome(stale.id)).toEqual({ kind: "rejected", reason: "wrong-screen" });
		expect(bridge.inputs.at(-1)).toEqual({ click: { slot: 9, button: "left", shift: false, screen: 6 } });
		bridge.holdQueue = false;
		const live = action({ kind: "ui-click", at: { slot: 36 }, button: "right", modifier: "shift", screenEvidence: observationId("o1") }, 1500);
		await input.replace(live, ["pulse"]);
		expect(await outcome(live.id)).toEqual({ kind: "expired" });
		expect(bridge.inputs.at(-1)).toEqual({ click: { slot: 36, button: "right", shift: true, screen: 6 } });
		bridge.stop();
	});

	test("a stop sends release_all", async () => {
		const bridge = new FakeBridge();
		const { input } = await rig(bridge);
		const walk = action({ kind: "move", direction: "forward", gait: "walk", jump: false, duration: 1000 }, 1000);
		await input.replace(walk, ["hold"]);
		await input.stop(fence(2), "operator-stop");
		expect(bridge.inputs.at(-1)).toEqual({ release_all: true });
		bridge.stop();
	});
});


describe("live pixels and the mod's screen", () => {
	test("the PNG decoder reads the bridge's frame into a brightness grid: sky above, ground below", () => {
		const grid = lumaGrid(FRAME, 16, 9)!;
		expect(grid.cells).toHaveLength(144);
		const mean = (row: number) => grid.cells.slice(row * 16, row * 16 + 16).reduce((a, b) => a + b, 0) / 16;
		expect(mean(0)).toBeGreaterThan(mean(8));
		expect(lumaGrid(new Uint8Array([1, 2, 3]), 16, 9)).toBeNull();
	});

	test("the analyzer's signature stays put for the same picture and moves for a different one", () => {
		const analyzer = pixelAnalyzer();
		const first = analyzer.features(FRAME)!;
		expect(analyzer.features(FRAME)).toEqual(first);
		const other = pixelAnalyzer({ change: 0, jump: 1000 });
		const a = other.features(FRAME)!;
		expect(other.features(FRAME)!.signature).not.toEqual(a.signature);
	});

	test("empty slots from the open menu remain named destinations in the GUI packet", () => {
		const screen = parseModScreen({ screen: "inventory", title: "Crafting", slots: [{ index: 9, name: "Oak Log", count: 1 }, { index: 36, count: 0 }] }).unwrap("inventory");
		expect(screen.slots).toEqual([{ slot: 9, place: null, item: "Oak Log", count: 1, tooltip: null }, { slot: 36, place: null, item: null, count: 0, tooltip: null }]);
		expect(renderScreenState(screen)).toContain("- slot 9: 1 Oak Log\n- slot 36: empty");
	});

	test("the mod's player menu while crafting: every slot has its group and index there, and the carried stack comes along", () => {
		const fixture = JSON.parse(readFileSync(join(import.meta.dir, "../../mod/src/test/resources/screen-inventory-crafting.json"), "utf8"));
		const screen = parseModScreen(fixture).unwrap("fixture");
		const at = (group: string, index: number) => screen.slots.find((s) => s.place?.group === group && s.place.index === index);

		expect(screen.slots).toHaveLength(46);
		expect(screen.slots.every((s) => s.place !== null)).toBe(true);
		expect(at("crafting", 0)).toMatchObject({ slot: 1, item: "Oak Log", count: 1 });
		expect(at("result", 0)).toMatchObject({ slot: 0, item: "Oak Planks", count: 4 });
		expect(at("hotbar", 8)).toMatchObject({ slot: 44, item: null });
		expect(screen.carried).toEqual({ item: "Oak Log", count: 1 });
		expect(parseModScreen({ ...fixture, screen: "world", title: undefined, slots: undefined }).unwrap("world").carried).toBeNull();
	});

	test("the mod's screen keys map to the agent's: world is game, furnace a container, and an absent HUD is null", () => {
		expect(parseModScreen({ screen: "world", hud: { health: 18, hunger: 20 } }).unwrap("world")).toEqual({ kind: "game", title: null, hud: { health: 18, hunger: 20, armor: 0, air: null, xpLevel: 0 }, slots: [], carried: null });
		expect(parseModScreen({ screen: "furnace", title: "Furnace" }).unwrap("furnace")).toMatchObject({ kind: "container", hud: null });
		expect(parseModScreen({ screen: "pause" }).unwrap("pause").kind).toBe("menu");
		expect(parseModScreen({ screen: "world", hud: { health: 99, hunger: 20 } }).isErr()).toBe(true);
		expect(parseModScreen({ kind: "game" }).isErr()).toBe(true);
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

describe("a session that starts with a menu open", () => {
	test("the first decision knows the menu: the screen is the bridge's, the GUI controller has the input, and the opening notice says so", async () => {
		const bridge = new FakeBridge();
		bridge.screen = { screen: "crafting", title: "Crafting", slots: [{ index: 3, name: "Oak Log", count: 4 }] };
		bridge.screenId = 5;
		const faux = fauxProvider({ provider: "faux-agent", models: [{ id: "faux-sonnet", reasoning: false, input: ["text", "image"], contextWindow: 200_000 }] });
		faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
		const models = createModels();
		models.setProvider(faux.provider);
		const store = new FrameStore();
		const readFrame = (image: Parameters<FrameStore["read"]>[0]) => store.read(image).unwrapOr(new Uint8Array());

		const runtime = await AgentRuntime.open({
			port: portOf(bridge, 1000),
			clock: systemClock,
			storage: new MemoryStorage(),
			models,
			model: { provider: "faux-agent", modelId: "faux-sonnet" },
			actionMode: "careful",
			instinct: new ScriptedMovement(hourMovementScript(readFrame, DRIVE_CHOICES), { clock: systemClock }),
			movement: new ScriptedMovement(hourMovementScript(readFrame), { clock: systemClock }),
			review: new ScriptedReview(() => ({ kind: "keep", usage: null }), { clock: systemClock }),
			gui: new ScriptedGui(hourGuiScript, { clock: systemClock }),
			analyzer: pixelAnalyzer(),
			store,
			session: sessionId("menu-start"),
			profile: { name: text("lamo", 60), about: text("A curious character.", 100) },
			standing: readStanding(),
			opening: "",
			processBoot: bootId("menu-start-1"),
		});

		(await runtime.start()).unwrap("start");
		const { screen, control } = runtime.state;
		expect(screen).toMatchObject({ kind: "crafting", title: "Crafting" });
		expect(control.owner).toBe("gui");
		expect(runtime.notices.map((n) => JSON.stringify(n.notice)).join("\n")).toContain("Screen: crafting");
		await runtime.shutdown();
		bridge.stop();
	});
});
