import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { imageFree } from "../src/frames.ts";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import type { BashRecord } from "../src/bash.ts";
import { connect } from "../../mcsdk/src/client.ts";
import type { HeartbeatListener } from "../src/heartbeats.ts";
import { type MainLoop, MainLoopNotOpened, openMainLoop, RUN_OVER, runStarted, subagentPrompt, systemPrompt } from "../src/main-loop.ts";
import { WIKI_POINTER } from "../src/knowledge.ts";
import type { Milestone } from "../src/run-facts.ts";
import type { NudgePacing } from "../src/stops.ts";
import { PROTOCOL_VERSION } from "../src/protocol.ts";
import { TOOL_NAMES, type ToolName } from "../src/tool-names.ts";
import { World } from "./sim/world.ts";
import { hostEnv, MCSDK_DIR, rawConnection, readTrace, SIM_IMAGE_ID, SIM_SET, type SimRuntime, simRuntime, testerSays, untimed } from "./support.ts";
import { RATE_LIMIT_POLICY } from "../src/models/rate-limit.ts";

type Call = ReturnType<typeof fauxToolCall>;

const MODEL = { provider: "faux-main", modelId: "faux" } as const;

const textOf = (message: Message): string =>
	message.role === "assistant" ? "" : !Array.isArray(message.content) ? message.content : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

/**
 * The main loop's model, scripted: each user message it is sent goes to `answer`, which returns the tool calls it makes; after their results it answers "ok" and ends its turn.
 * It keeps what it heard, the tool results it got with their images, and the tools each request listed.
 */
const scriptedModel = (answer: (heard: string) => Call[]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
	const heard: string[] = [];
	const results: { tool: string; text: string; images: { mimeType: string; data: string }[]; isError: boolean }[] = [];
	const listed = new Set<string>();
	let answers = 0;

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);

		for (const message of context.messages) if (message.role === "system") for (const tool of message.toolsAdded ?? []) listed.add(tool.name);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult") {
			for (const message of context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1))
				if (message.role === "toolResult")
					results.push({
						tool: message.toolName,
						text: textOf(message),
						images: message.content.flatMap((block) => (block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : [])),
						isError: message.isError,
					});
			answers += 1;

			return fauxAssistantMessage(fauxText("ok"));
		}

		const said = last === undefined ? "" : untimed(textOf(last));
		const calls = answer(said);

		heard.push(said);

		if (calls.length > 0) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
		answers += 1;

		return fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, heard, results, listed, answers: () => answers };
};

const until = async (held: () => boolean, ms = 30_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const WALK = `import { mcsdk } from "mcsdk";

await mcsdk.core.takeControl();
await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1500 });
console.log("walked");
`;

const open = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, disabled: readonly ToolName[] = []): Promise<MainLoop> =>
	openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: "lamo",
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled,
	});

const NUDGE = "The run is still going:";

const STOP_NOTE = "Text you write about stopping is read only after the run, not during it: say it once, then get back to work.";

/** A nudge in a run with an hour left, a player who holds nothing and no milestones. */
const PLAIN_NUDGE = `${NUDGE} 1 hour left. Nothing of yours is running.\nHolding now: nothing.\n${STOP_NOTE}`;

/** Heartbeats a test fires by hand, through `hear()`, the main loop's listener (null once it stopped listening). */
const handHeartbeats = () => {
	let hear: HeartbeatListener | null = null;

	return {
		listen: (next: HeartbeatListener | null) => {
			hear = next;
		},
		hear: () => hear,
	};
};

const START = { kind: "run-started", objective: "Make a crafting table.", seconds: 3600 } as const;

const RUN_STARTED = runStarted(START.objective, START.seconds);

/** A main loop with an hour of its run left. */
const openTimed = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, run: { player?: string; milestones?: readonly Milestone[]; nudgePacing?: NudgePacing } = {}): Promise<MainLoop> =>
	openMainLoop({
		nudgePacing: run.nudgePacing,
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 3_600_000,
		player: run.player ?? null,
		milestones: run.milestones,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled: [],
	});

const ABOUT = { harness: "programming-agent", objective: "walk", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: { available: TOOL_NAMES, disabled: [] }, imageWindow: IMAGE_WINDOW } as const;

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("its tools write, run, edit and read files; a chat message arrives while a program runs, and its bash command's end arrives as an event; the trace, the manifest and the records follow", async () => {
		const t = await simRuntime({ about: ABOUT });
		let endAtChat: BashRecord["end"] | "unread" = "unread";

		const model = scriptedModel((heard) => {
			if (heard.startsWith("Chat from tester: walk"))
				return [fauxToolCall("write", { path: "walk.ts", content: WALK }), fauxToolCall("bash", { command: `${process.execPath} run walk.ts`, async: true })];

			if (heard.startsWith("Chat from aditya")) {
				const record: BashRecord = JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8"));

				endAtChat = record.end;

				return [fauxToolCall("edit", { path: "walk.ts", edits: [{ oldText: "walked", newText: "walked far" }] })];
			}

			if (heard.startsWith("bash 1 ended")) return [fauxToolCall("read", { path: "walk.ts", offset: 5 })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("walk"));
		await until(() => t.sim.heldKeys.includes("forward"));
		t.sim.chat.arrive("aditya", "hello there");
		await until(() => model.heard.some((heard) => heard.startsWith("bash 1 ended")) && model.results.some((result) => result.tool === "read"));
		await loop.stop();
		await t.runtime.stop({ ended: "stopped" });

		expect(model.heard).toEqual([
			"Chat from tester: walk",
			"Chat from aditya: hello there",
			expect.stringMatching(/^bash 1 ended: ran \d+\.\d s, exit code 0\. Output \(tail of \S+\/\.bash\/1\.log\):\nwalked\n$/),
		]);
		expect(endAtChat).toBeNull();
		expect(model.results.find((result) => result.tool === "bash")?.text).toStartWith("running, id 1.");
		expect(model.results.find((result) => result.tool === "read")).toMatchObject({ isError: false, text: 'console.log("walked far");\n' });

		const trace = readTrace(t.runtime.layout.trace);
		const calls = trace.filter((line) => line.kind === "tool-call");
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const record = JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8"));

		expect(calls.map((line) => [line.name, line.status, line.attrs.path ?? null])).toEqual([
			["write", "ok", "walk.ts"],
			["bash", "ok", null],
			["edit", "ok", "walk.ts"],
			["read", "ok", "walk.ts"],
		]);
		expect(calls.every((line) => line.parent !== null && turns.has(line.parent))).toBe(true);
		expect(record).toMatchObject({ id: 1, mode: "async", parent: calls[1]?.span, end: { status: { kind: "exited", code: 0 }, event: true } });
		expect(trace.find((line) => line.kind === "execution")).toMatchObject({
			parent: record.span,
			attrs: { program: join(t.runtime.layout.workspace, "walk.ts"), source: new Bun.CryptoHasher("sha256").update(WALK).digest("hex") },
		});
		expect(new Set(trace.map((line) => line.span)).size).toBe(trace.length);

		const { layout } = t.runtime;
		const manifest = JSON.parse(readFileSync(layout.manifest, "utf8"));

		expect(manifest).toMatchObject({
			run: "run-1",
			status: "finished",
			harness: "programming-agent",
			mainModel: "main",
			objective: "walk",
			outcome: { ended: "stopped" },
			models: {},
			limits: { spendUsd: 5, modelCallsInFlight: 4, modelCallsInFlightPerExecution: 2, logRecords: 10_000, logBytes: 50_000_000, timeCapS: 60 },
			switches: { heightGrid: false, crosshair: false, entities: false },
			versions: { imageId: SIM_IMAGE_ID },
			tools: { available: [...TOOL_NAMES], disabled: [] },
			pause: RATE_LIMIT_POLICY,
		});
		expect(Date.parse(manifest.endedAt)).toBeGreaterThanOrEqual(Date.parse(manifest.startedAt));
		expect(readFileSync(join(layout.savedWorkspace, "walk.ts"), "utf8")).toBe(WALK.replace("walked", "walked far"));
		expect(readFileSync(layout.conversation, "utf8")).toContain(`[call bash] {"command":"${process.execPath} run walk.ts","async":true}`);
		t.remove();
	}, 60_000);

	test("read shows a frame a program saved from an observation as an image, and a missing file is an error result", async () => {
		const t = await simRuntime({ about: ABOUT }, new World(), FRAME_PNG);

		t.write("save.ts", `import { mcsdk } from "mcsdk";\n\nconst seen = await mcsdk.core.observe();\n\nif (seen.isOk()) await Bun.write("frame.png", Buffer.from(seen.value.png ?? "", "base64"));\n`);

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: look")
				return [fauxToolCall("bash", { command: `${process.execPath} run save.ts` }), fauxToolCall("read", { path: "frame.png" }), fauxToolCall("read", { path: "gone.png" })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("look"));
		await until(() => model.results.filter((result) => result.tool === "read").length === 2);
		await loop.stop();

		const read = model.results.filter((result) => result.tool === "read");

		expect(read.map(({ isError, images }) => ({ isError, images: images.length }))).toEqual([
			{ isError: false, images: 1 },
			{ isError: true, images: 0 },
		]);
		expect(read[0]?.images).toEqual([{ mimeType: "image/png", data: Buffer.from(FRAME_PNG).toString("base64") }]);
		expect(
			readTrace(t.runtime.layout.trace)
				.filter((line) => line.kind === "tool-call" && line.name === "read")
				.map((line) => line.status),
		).toEqual(["ok", "error"]);
		await t.stop();
	}, 60_000);

	test("with frames off, read refuses a file that is an image by its content, whatever its name, and still reads text; no request carries an image", async () => {
		const t = await simRuntime({ about: ABOUT, frames: false }, new World(), FRAME_PNG);

		writeFileSync(join(t.runtime.layout.workspace, "notes.txt"), FRAME_PNG);
		t.write("plan.txt", "find a tree");

		const model = scriptedModel((heard) => (heard === "Chat from tester: look" ? [fauxToolCall("read", { path: "notes.txt" }), fauxToolCall("read", { path: "plan.txt" })] : []));

		const loop = await openMainLoop({
			segmentPlayedMs: () => 0,
			playedMs: () => 0,
			leftMs: () => 0,
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: imageFree(model.models),
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			player: null,
			objective: "Make a crafting table.",
			startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
			disabled: [],
			frames: false,
		});

		await loop.deliver(testerSays("look"));
		await until(() => model.results.filter((result) => result.tool === "read").length === 2);
		await loop.stop();

		expect(model.results.map(({ text, images, isError }) => ({ text, images: images.length, isError }))).toEqual([
			{ text: expect.stringMatching(/^FramesOff: notes\.txt is an image; this run has frames off/), images: 0, isError: true },
			{ text: "find a tree", images: 0, isError: false },
		]);
		expect(readTrace(t.runtime.layout.trace).filter((line) => line.name === "frames-off")).toMatchObject([{ status: "refused", attrs: { tool: "read", path: "notes.txt" } }]);
		await t.stop();
	}, 60_000);

	test("chat from another player arrives labelled with its sender and a line from the server as a server message, neither as a user message", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive("aditya", "hello there");
		await until(() => model.heard.length === 1);
		t.sim.chat.arrive(null, "The server restarts in 5 minutes");
		await until(() => model.heard.length === 2);
		await loop.stop();

		expect(model.heard).toEqual(["Chat from aditya: hello there", "Server message: The server restarts in 5 minutes"]);
		await t.stop();
	}, 60_000);

	test("a hit, a whisper and a lost and regained connection arrive as plain lines; a whisper the player sent does not, and fire is told once within a few seconds", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);
		const { modEvents } = t.sim;

		const told = async (count: number): Promise<void> => until(() => model.heard.length === count);

		modEvents.happen({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "left" } });
		await told(1);
		modEvents.happen({ kind: "hurt", cause: "fall", amount: 4 });
		await told(2);
		modEvents.happen({ kind: "hurt", cause: "fire", amount: 1 });
		modEvents.happen({ kind: "hurt", cause: "fire", amount: 1 });
		await told(3);
		modEvents.happen({ kind: "whisper", from: "lamo", to: "Alex", text: "on my way", own: true });
		modEvents.happen({ kind: "whisper", from: "Alex", to: "lamo", text: "meet at the tree", own: false });
		await told(4);
		modEvents.happen({ kind: "disconnected", reason: "Timed out", rejoining: true });
		await told(5);
		modEvents.happen({ kind: "reconnected", attempts: 2 });
		await told(6);
		await loop.stop();

		expect(model.heard).toEqual([
			"Hurt 3: zombie, 2 blocks left.",
			"Hurt 4: fall damage.",
			"Hurt 1: fire.",
			"Whisper from Alex: meet at the tree",
			"Disconnected from the server: Timed out. The game client is trying to rejoin.",
			"Back on the server after 2 tries. The player is where the server put it.",
		]);
		await t.stop();
	}, 60_000);

	test("a program's note arrives labelled with the program that sent it", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);
		const program = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/code/watch-damage.ts" } }));

		(await program.core.notify("health 20 -> 14 at 12:00:00 UTC")).unwrap();
		await until(() => model.heard.length === 1);
		await loop.stop();

		expect(model.heard).toEqual(["Note from /work/code/watch-damage.ts: health 20 -> 14 at 12:00:00 UTC"]);
		await t.stop();
	}, 60_000);

	test("notes that wait during a tool call go in at the next boundary as one event, each line with its time and program", async () => {
		const t = await simRuntime({ about: ABOUT });
		const program = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/code/watch.ts" } }));

		const model = scriptedModel((heard) => {
			if (heard !== "Chat from tester: go") return [];
			void (async () => {
				for (const text of ["one", "two", "three"]) (await program.core.notify(text)).unwrap();
			})();

			return [fauxToolCall("bash", { command: "sleep 2" })];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("go"));
		await until(() => model.heard.length === 2);
		await loop.stop();

		expect(model.heard[1]).toMatch(
			/^Notes from programs:\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: one\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: two\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: three$/,
		);
		await t.stop();
	}, 60_000);

	test("a bash command's end, a server message and a death that come during one tool call all go in at the next boundary, each with the time it happened and the time played", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
		const fresh: string[][] = [];

		const respond = (context: TranscriptContext): AssistantMessage => {
			faux.appendResponses([respond]);
			fresh.push(context.messages.slice(context.messages.findLastIndex((message) => message.role === "assistant") + 1).flatMap((message) => (message.role === "user" ? [textOf(message)] : [])));

			return fresh.length === 1
				? fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2", async: true }), fauxToolCall("bash", { command: "sleep 4" })], { stopReason: "toolUse" })
				: fauxAssistantMessage(fauxText("ok"));
		};

		faux.setResponses([respond]);
		const models = createModels();

		models.setProvider(faux.provider);

		const loop = await openMainLoop({
			playedMs: () => 6_515_000,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace),
			disabled: [],
		});

		const record = (): BashRecord | null => (existsSync(join(t.runtime.layout.bash, "1.json")) ? JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8")) : null);

		await loop.deliver(testerSays("go"));
		await until(() => (record()?.end ?? null) !== null);
		t.sim.chat.arrive(null, "The server restarts in 5 minutes");
		world.screen = "death";
		await until(() => fresh.length === 2, 15_000);
		await loop.stop();

		const [, next = []] = fresh;
		const stamp = /^\[\d{2}:\d{2}:\d{2} UTC, 1:48:3[0-5] elapsed\] /;

		expect(next.map(untimed)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^bash 1 ended: ran 0\.\d s, exit code 0\./),
				"Server message: The server restarts in 5 minutes",
				expect.stringMatching(/^The player died\. The runtime pressed respawn\./),
			]),
		);
		expect(next).toHaveLength(3);
		expect(next.every((text) => stamp.test(text))).toBe(true);
		expect(next.find((text) => untimed(text).startsWith("bash 1 ended"))).toStartWith(`[${record()?.end?.at.slice(11, 19)} UTC, `);
		await t.stop();
	}, 60_000);

	test("a turn that ends with nothing of the agent's running brings a nudge at once, and so does each turn after it, with no cap", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.heard.length >= 11);
		await Bun.sleep(500);
		await loop.stop();

		expect(model.heard.slice(0, 11)).toEqual([RUN_STARTED, ...Array.from({ length: 10 }, () => PLAIN_NUDGE)]);
		expect(loop.nudges()).toBeGreaterThanOrEqual(10);
		await t.stop();
	}, 60_000);

	test("with nudge pacing, once the last replies in a row had no tool call the nudge at a stop comes only after the wait", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await openTimed(t, model, { nudgePacing: { after: 2, waitMs: 2000 } });

		await loop.deliver(START);
		await until(() => model.heard.length >= 2);
		await Bun.sleep(1000);
		expect(model.heard).toHaveLength(2);
		await until(() => model.heard.length >= 3);
		await loop.stop();

		expect(model.heard).toEqual([RUN_STARTED, PLAIN_NUDGE, PLAIN_NUDGE]);
		await t.stop();
	}, 60_000);

	test("a program connected to the broker keeps the run from a stop: the nudge comes once it hangs up", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const program = rawConnection(t.runtime.layout.socket);

		expect(await program.send({ id: "h", kind: "hello", protocol: PROTOCOL_VERSION })).toMatchObject({ ok: true });
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.answers() === 1);
		await Bun.sleep(500);
		const heardWhileConnected = model.heard.length;

		program.socket.end();
		await until(() => model.heard.length >= 4);
		await loop.stop();

		expect(heardWhileConnected).toBe(1);
		expect(model.heard.slice(1).every((heard) => heard.startsWith(NUDGE))).toBe(true);
		await t.stop();
	}, 60_000);

	test("a pending one-shot heartbeat holds off the nudge; each heartbeat that fires starts a turn with its note, and the nudge comes once none is pending", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const heartbeats = handHeartbeats();
		const loop = await openTimed({ ...t, runtime: { ...t.runtime, heartbeats } }, model);
		const time = new Date().toISOString();

		heartbeats.hear()?.pending(1);
		await loop.deliver(START);
		await until(() => model.answers() === 1);
		await Bun.sleep(500);
		const heardWhilePending = model.heard.length;

		heartbeats.hear()?.fired({ id: "h2", everyMs: 300_000, note: null, time, count: 1 });
		await until(() => model.answers() === 2);
		await Bun.sleep(500);
		const heardWithRecurring = model.heard.length;

		heartbeats.hear()?.fired({ id: "h1", everyMs: null, note: "check the furnace", time, count: 1 });
		heartbeats.hear()?.pending(0);
		await until(() => model.heard.length >= 4);
		await loop.stop();

		expect(heardWhilePending).toBe(1);
		expect(heardWithRecurring).toBe(2);
		expect(model.heard.slice(0, 4)).toEqual([RUN_STARTED, "Heartbeat h2 (every 5m).", "Heartbeat h1: check the furnace", PLAIN_NUDGE]);
		expect(heartbeats.hear()).toBeNull();
		await t.stop();
	}, 60_000);

	test("a running watch-damage.ts holds off the nudge, its note starts a turn like any message, and the nudge comes once it ends", async () => {
		const world = new World();
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const watcher = join(t.root, "watch-damage.ts");

		writeFileSync(watcher, readFileSync(join(import.meta.dir, "..", "code-template", "watch-damage.ts"), "utf8"));
		const watching = Bun.spawn(["bun", "run", watcher], { cwd: t.root, env: { ...process.env, MCSDK_BROKER: t.runtime.layout.socket }, stdout: "ignore" });

		await new Promise<void>((connected) => t.runtime.executions.listen((live) => (live > 0 ? connected() : undefined)));
		t.runtime.executions.listen(null);
		const loop = await openTimed(t, model);

		await loop.deliver(START);
		await until(() => model.answers() === 1);
		world.health = 14;
		await until(() => model.heard.length === 2);
		await Bun.sleep(500);
		const heardWhileWatching = [...model.heard];

		watching.kill();
		await until(() => model.heard.length >= 3);
		await loop.stop();

		expect(heardWhileWatching).toEqual([RUN_STARTED, expect.stringMatching(new RegExp(`^Note from ${watcher}: health 20 -> 14 at \\d{2}:\\d{2}:\\d{2} UTC$`))]);
		expect(model.heard[2]).toStartWith(NUDGE);
		await t.stop();
	}, 60_000);

	test("a message on its way when a turn ends starts the next turn, and the nudge comes only after that one", async () => {
		const t = await simRuntime({ about: ABOUT });
		let loop: MainLoop | null = null;

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: a") void loop?.deliver(testerSays("b"));

			return [];
		});

		loop = await openTimed(t, model);
		await loop.deliver(testerSays("a"));
		await until(() => model.heard.length >= 5);
		await loop.stop();

		expect(model.heard.slice(0, 2)).toEqual(["Chat from tester: a", "Chat from tester: b"]);
		expect(model.heard.slice(2).every((heard) => heard.startsWith(NUDGE))).toBe(true);
		await t.stop();
	}, 60_000);

	test("with the state dump on, a bash result, a nudge and a death each end with the state the newest frame shows, and with nothing where the conversation was sent the same state last", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel((heard) => (heard === RUN_STARTED ? [fauxToolCall("bash", { command: "echo hi" }), fauxToolCall("bash", { command: "echo again" })] : []));

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 3_600_000,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
			disabled: [],
			stateDump: true,
		});

		await loop.deliver(START);
		await until(() => model.heard.some((heard) => heard.startsWith(NUDGE)));
		world.hunger = 6;
		world.screen = "death";
		await until(() => model.heard.some((heard) => heard.startsWith("The player died.")));
		await loop.stop();

		const stated = /\n\nState: screen (game|death); health \d+\/20[^]*$/;

		const [first, second] = model.results.filter(({ tool }) => tool === "bash");

		expect(first?.text).toMatch(new RegExp(`^exit code 0\\.[^]*hi\\n${stated.source}`));
		expect(second?.text).toMatch(/^exit code 0\.[^]*again\n$/);
		expect(second?.text).not.toContain("State");
		expect(model.heard.find((heard) => heard.startsWith(NUDGE))).not.toContain("State");
		// Nudges keep coming, so the one after the change has already told the new state, and the death message may then carry no state.

		expect(model.heard.some((heard) => heard.startsWith(NUDGE) && stated.test(heard))).toBe(true);
		expect(model.heard.find((heard) => heard.startsWith("The player died."))).not.toContain("unchanged");
		await t.stop();
	}, 60_000);

	test("a nudge tells the facts the player could see: what it holds, the milestones its chat showed and the next one missing, and after a death its line and what it lost", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);

		const loop = await openTimed(t, model, {
			player: "lamo",
			milestones: [
				{ title: "Stone Age", needs: "mine stone with a pickaxe" },
				{ title: "Acquire Hardware", needs: "smelt an iron ingot" },
			],
		});

		world.give({ name: "oak_log", count: 12 });
		t.sim.chat.arrive(null, "lamo has made the advancement [Stone Age]");
		await loop.deliver(START);
		await until(() => model.heard.some((heard) => heard.includes("Holding now: 12 oak_log.") && heard.includes("Milestones reached: Stone Age.")), 10_000);

		const nudge = model.heard.findLast((heard) => heard.startsWith(NUDGE) && heard.includes("Milestones reached: Stone Age."));

		expect(nudge).toBe(`${NUDGE} 1 hour left. Nothing of yours is running.\nHolding now: 12 oak_log.\nMilestones reached: Stone Age.\nNext: Acquire Hardware (smelt an iron ingot).\n${STOP_NOTE}`);

		await Bun.sleep(2500);
		t.sim.chat.arrive(null, "lamo drowned");
		world.items.clear();
		world.screen = "death";
		await until(() => model.heard.some((heard) => heard.startsWith(NUDGE) && heard.includes("Last death at")), 10_000);
		await loop.stop();

		const after = model.heard.findLast((heard) => heard.startsWith(NUDGE) && heard.includes("Last death at"));

		expect(after).toMatch(/\nLast death at \d\d:\d\d:\d\d UTC, 0:00:00 elapsed: lamo drowned\. It lost 12 oak_log\.\nHolding now: nothing\.\nMilestones reached: Stone Age\./);
		await t.stop();
	}, 60_000);

	test("a death arrives as one event, after the respawn press: the game's death line from chat, the press and the kept frame; the line is not chat as well", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive(null, "lamo was slain by Zombie");
		world.screen = "death";
		await until(() => model.heard.length === 1);
		await Bun.sleep(2500);
		await loop.stop();

		expect(model.heard).toEqual([expect.stringMatching(/^lamo was slain by Zombie\. The runtime pressed respawn\. The death screen is frame \S+\.$/)]);
		expect(world.taps).toEqual(["respawn"]);
		await t.stop();
	}, 60_000);

	test("a death with no death line in chat within 2 s says the player died; a line about the player with no death is chat", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive(null, "lamo has made the advancement [Stone Age]");
		await until(() => model.heard.length === 1, 5000);
		world.screen = "death";
		await until(() => model.heard.length === 2, 5000);
		await loop.stop();

		expect(model.heard).toEqual(["Server message: lamo has made the advancement [Stone Age]", expect.stringMatching(/^lamo died\. The runtime pressed respawn\. The death screen is frame \S+\.$/)]);
		await t.stop();
	}, 60_000);

	test("a reply that failed with a 429 is a turn with status error that names the error, and the retried reply follows it", async () => {
		const t = await simRuntime({ about: ABOUT });
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
		const models = createModels();
		const rateLimited = `429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`;

		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: rateLimited }), fauxAssistantMessage(fauxText("ok"))]);
		models.setProvider(faux.provider);

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace),
			disabled: [],
		});

		const turns = () => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn");

		await loop.deliver(testerSays("walk"));
		await until(() => turns().length === 2);
		await loop.stop();

		expect(turns()).toMatchObject([
			{ status: "error", attrs: { stopReason: "error", error: rateLimited } },
			{ status: "ok", attrs: { stopReason: "stop", error: null } },
		]);
		await t.stop();
	}, 60_000);

	test("a tool whose runtime call throws still gets its tool-call span, with status error", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel((heard) => (heard === "Chat from tester: greet" ? [fauxToolCall("bash", { command: "true" })] : []));

		const failing = async () =>
			Object.assign(await hostEnv(t.runtime.layout.workspace), {
				exec: () => {
					throw new Error("the environment's channel closed");
				},
			});

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: failing,
			disabled: [],
		});

		await loop.deliver(testerSays("greet"));
		await until(() => model.results.length > 0);
		await loop.stop();

		const trace = readTrace(t.runtime.layout.trace);
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const call = trace.find((line) => line.kind === "tool-call" && line.name === "bash");

		expect(model.results).toEqual([{ tool: "bash", text: expect.stringContaining("the environment's channel closed"), images: [], isError: true }]);
		expect(call).toMatchObject({ status: "error", attrs: { error: expect.stringContaining("the environment's channel closed") } });
		expect(turns.has(call?.parent ?? "none")).toBe(true);
		await t.stop();
	}, 60_000);

	test("property: the calls of one message run at once, but those of a message with a bash call run one after another in call order, and bash sees the writes before it", async () => {
		const t = await simRuntime({ about: ABOUT });
		let pending: Call[] = [];
		const model = scriptedModel(() => pending);

		const slowReads = async () => {
			const env = await hostEnv(t.runtime.layout.workspace);
			const openReader = env.openBinaryReader.bind(env);

			return Object.assign(env, { openBinaryReader: async (...args: Parameters<typeof openReader>) => (await Bun.sleep(200), openReader(...args)) });
		};

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: slowReads,
			disabled: [],
		});

		const log = join(t.runtime.layout.workspace, "order.log");
		let cases = 0;

		t.write("note.txt", "kept\n");

		try {
			await hegel.testAsync(
				async (tc) => {
					const kinds = tc.draw(gs.arrays(gs.sampledFrom(["read", "write", "bash"] as const), { minSize: 2, maxSize: 5 }));

					pending = kinds.map((kind, i) =>
						kind === "read"
							? fauxToolCall("read", { path: "note.txt" })
							: kind === "write"
								? fauxToolCall("write", { path: "w.txt", content: `${i}` })
								: fauxToolCall("bash", { command: `echo "$(cat w.txt 2>/dev/null) ${i}" >> order.log` }),
					);
					rmSync(log, { force: true });
					rmSync(join(t.runtime.layout.workspace, "w.txt"), { force: true });
					const before = { results: model.results.length, trace: readTrace(t.runtime.layout.trace).length };

					await loop.deliver(testerSays(`case ${++cases}`));
					await until(() => model.results.length >= before.results + kinds.length);

					const spans = readTrace(t.runtime.layout.trace)
						.slice(before.trace)
						.filter((line) => line.kind === "tool-call")
						.map((line) => ({ name: line.name, start: Date.parse(line.start), end: Date.parse(line.end ?? "") }));

					expect(model.results.slice(before.results).map((result) => result.tool)).toEqual(kinds);

					if (kinds.includes("bash")) {
						const lastWrite = (i: number) => kinds.slice(0, i).lastIndexOf("write");

						expect(spans.toSorted((a, b) => a.start - b.start).map((span) => span.name)).toEqual(kinds);
						expect(spans.toSorted((a, b) => a.start - b.start).every((span, i, all) => i === 0 || span.start >= (all[i - 1]?.end ?? Infinity))).toBe(true);
						expect(readFileSync(log, "utf8")).toBe(kinds.flatMap((kind, i) => (kind === "bash" ? [`${lastWrite(i) === -1 ? "" : lastWrite(i)} ${i}\n`] : [])).join(""));
					} else {
						const reads = spans.filter((span) => span.name === "read");

						if (reads.length > 1) expect(Math.max(...reads.map((span) => span.start))).toBeLessThan(Math.min(...reads.map((span) => span.end)));
					}
				},
				{ testCases: 15 },
			);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 120_000);

	describe("a disabled tool", () => {
		let t: SimRuntime;

		beforeAll(async () => {
			t = await simRuntime({ about: ABOUT });
		});

		afterAll(async () => {
			await t.stop();
		});

		test("property: stays listed, and any call of it returns ToolDisabled and changes nothing in the workspace, the bash records, the papercut log, the chat or the keys", async () => {
			let pending: Call[] = [];
			const model = scriptedModel(() => pending);
			const loop = await open(t, model, TOOL_NAMES);
			const { layout } = t.runtime;
			let cases = 0;

			const arbitraryCall = gs.sampledFrom<ToolName>([...TOOL_NAMES]).map((tool): Call => {
				switch (tool) {
					case "read":
						return fauxToolCall(tool, { path: "walk.ts" });
					case "write":
						return fauxToolCall(tool, { path: "planted.ts", content: "1" });
					case "edit":
						return fauxToolCall(tool, { path: "walk.ts", edits: [{ oldText: "walked", newText: "planted" }] });
					case "bash":
						return fauxToolCall(tool, { command: "touch planted" });
				}
			});

			t.write("walk.ts", WALK);

			await hegel.testAsync(
				async (tc) => {
					pending = tc.draw(gs.arrays(arbitraryCall, { minSize: 1, maxSize: 4 }));
					const before = model.answers();
					const results = model.results.length;

					await loop.deliver(testerSays(`case ${++cases}`));
					await until(() => model.answers() > before);

					expect(model.results.slice(results).map((result) => [result.tool, result.isError, result.text.includes("ToolDisabled")])).toEqual(pending.map((call) => [call.name, true, true]));
				},
				{ testCases: 15 },
			);
			await loop.stop();

			expect([...model.listed].sort()).toEqual([...TOOL_NAMES, "task"].sort());
			expect(readdirSync(layout.workspace).sort()).toEqual(["code", "docs", "events.jsonl", "notes", "skills", "walk.ts"]);
			expect(readFileSync(join(layout.workspace, "walk.ts"), "utf8")).toBe(WALK);
			expect(readdirSync(layout.bash)).toEqual([]);
			expect(existsSync(layout.papercuts)).toBe(false);
			expect(t.sim.chat.sent).toEqual([]);
			expect(readTrace(layout.trace).filter((line) => line.kind === "game-action" || line.kind === "execution")).toEqual([]);
			expect(
				readTrace(layout.trace)
					.filter((line) => line.kind === "tool-call")
					.every((line) => line.status === "refused"),
			).toBe(true);
		}, 120_000);
	});
});

describe("the post-run turn", () => {
	const TRY = `import { mcsdk } from "mcsdk";

const taken = await mcsdk.core.takeControl();
const moved = await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 300 });

console.log(\`take \${taken.isOk() ? "held" : taken.error.kind}, move \${moved.isOk() ? "applied" : moved.error.kind}\`);
`;

	const PAPERCUT = `${process.execPath} ${join(MCSDK_DIR, "commands", "papercut.ts")} "walk ends early" --expected "a walk" --happened "a stop"`;

	const LIMITS = { ms: 60_000, outputTokens: 1_000_000 };

	/** A model that never ends its turn: every reply runs one more bash command. */
	const endlessModel = () => {
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });

		const respond = (): AssistantMessage => {
			faux.appendResponses([respond]);

			return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.05" })], { stopReason: "toolUse" });
		};

		faux.setResponses([respond]);
		const models = createModels();

		models.setProvider(faux.provider);

		return { models, heard: [], results: [], listed: new Set<string>(), answers: () => 0 };
	};

	const phases = (t: SimRuntime) => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "phase");

	test("hears the end of the run once, after game input closed and the walk in progress let go of its keys: its code is refused control, its papercut is stamped post-run, and its turns hang under one post-run span", async () => {
		const t = await simRuntime({ about: ABOUT });

		t.write("walk.ts", WALK.replace("1500", "8000"));
		t.write("try.ts", TRY);

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: walk") return [fauxToolCall("bash", { command: `${process.execPath} run walk.ts`, async: true })];

			if (heard === RUN_OVER) return [fauxToolCall("bash", { command: `${process.execPath} run try.ts` }), fauxToolCall("bash", { command: PAPERCUT })];

			return [];
		});

		const loop = await open(t, model);

		try {
			await loop.deliver(testerSays("walk"));
			await until(() => t.sim.heldKeys.includes("forward"));
			await loop.postRun(LIMITS, new AbortController().signal);

			expect(t.sim.heldKeys).toEqual([]);
			expect(model.heard.filter((heard) => heard === RUN_OVER)).toHaveLength(1);
			expect(model.results.filter((result) => result.tool === "bash").map((result) => result.text)).toEqual([
				expect.stringContaining("running, id 1"),
				expect.stringContaining("take NoControl, move NoControl"),
				expect.stringContaining("recorded"),
			]);
			expect(
				readFileSync(t.runtime.layout.papercuts, "utf8")
					.split("\n")
					.filter((line) => line !== "")
					.map((line) => JSON.parse(line).stamp.phase),
			).toEqual(["post-run"]);
			const [phase, ...more] = phases(t);

			expect(more).toEqual([]);
			expect(phase).toMatchObject({ name: "post-run", parent: null, attrs: { ended: "turn-ended", limits: LIMITS } });
			const turns = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn" && line.start >= (phase?.start ?? ""));

			expect(turns.length).toBeGreaterThan(0);
			expect(turns.every((line) => line.parent === phase?.span)).toBe(true);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("with game input closed, the turn can still write: a program it leaves in /work/skills and a lesson in /work/notes stay in the workspace for the harvest", async () => {
		const t = await simRuntime({ about: ABOUT });
		const skill = "// Chops the log in front. Run: bun run /work/skills/chop.ts. Prints the logs held.\nconsole.log(0);\n";
		const note = "Drowned at 4:10 walking into a lake. Check the ground ahead for water before each step.\n";

		const model = scriptedModel((heard) =>
			heard === RUN_OVER ? [fauxToolCall("bash", { command: `echo ${btoa(skill)} | base64 -d > skills/chop.ts && echo ${btoa(note)} | base64 -d > notes/drowning.md` })] : [],
		);

		const loop = await open(t, model);

		try {
			await loop.postRun(LIMITS, new AbortController().signal);

			expect(readFileSync(join(t.runtime.layout.workspace, "skills", "chop.ts"), "utf8")).toBe(skill);
			expect(readFileSync(join(t.runtime.layout.workspace, "notes", "drowning.md"), "utf8")).toBe(note);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("property: a conversation that never ends its turn is cut at the time limit or at the output token cap, whichever comes first, or when the run is stopped", async () => {
		await hegel.testAsync(
			async (tc) => {
				const bound = tc.draw(gs.sampledFrom(["time", "tokens", "stopped"] as const));
				const t = await simRuntime({ about: ABOUT });
				const loop = await open(t, endlessModel());
				const stopping = new AbortController();
				const limits = { ms: bound === "time" ? 300 : 60_000, outputTokens: bound === "tokens" ? 1 : 1_000_000 };

				try {
					const started = performance.now();
					const postRun = loop.postRun(limits, stopping.signal);

					if (bound === "stopped") setTimeout(() => stopping.abort(), 300);
					await postRun;

					expect(performance.now() - started).toBeLessThan(10_000);
					expect(phases(t)).toEqual([expect.objectContaining({ name: "post-run", attrs: expect.objectContaining({ ended: bound }) })]);
				} finally {
					await loop.stop();
					await t.stop();
				}
			},
			{ testCases: 6 },
		);
	}, 120_000);
});

describe("the agent's own docs and code folders", () => {
	const seedDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "knowledge-seed-"));

		mkdirSync(join(dir, "docs"));
		mkdirSync(join(dir, "code", "moves"), { recursive: true });
		writeFileSync(join(dir, "code", "moves", "walk.ts"), WALK);
		writeFileSync(join(dir, "docs", "doors.md"), "doors open with use\n");
		writeFileSync(join(dir, "notes.txt"), "outside the folder\n");

		return dir;
	};

	const play = async (more: { knowledgeSeed?: string }) => {
		const t = await simRuntime({ about: ABOUT, ...more });
		const model = scriptedModel((heard) => (heard.startsWith("Chat from tester") ? [fauxToolCall("bash", { command: "ls -AR docs code; echo learned > docs/new.md" })] : []));
		const loop = await open(t, model);

		await loop.deliver(testerSays("look"));
		await until(() => model.results.some((result) => result.tool === "bash"));
		await loop.stop();
		await t.runtime.stop({ ended: "stopped" });

		return { t, listing: model.results.find((result) => result.tool === "bash")?.text ?? "", manifest: JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")) };
	};

	test("start with the SDK's readme and the example program in a run, which the manifest records, and what the agent writes there is kept with the workspace", async () => {
		const { t, listing, manifest } = await play({});

		try {
			expect(listing).toEndWith(
				"code:\nalert.ts\nhold-until.ts\ninventory.ts\nmain.ts\nmine.ts\npackage.json\nstatus.ts\ntsconfig.json\nwalk-until.ts\nwatch-damage.ts\n\ndocs:\nHARNESS.md\nREADME.md\n",
			);
			expect(manifest.knowledge).toEqual({ seedSha256: null });
			expect(readFileSync(join(t.runtime.layout.savedWorkspace, "docs", "new.md"), "utf8")).toBe("learned\n");
		} finally {
			t.remove();
		}
	}, 60_000);

	test("hold the seed's docs and code, the SDK's readme and no example program when the run was seeded, with the hash of what was seeded in the manifest, and leave the seed as it was", async () => {
		const seed = seedDir();
		const { t, listing, manifest } = await play({ knowledgeSeed: seed });

		try {
			expect(listing).toContain("walk.ts");
			expect(listing).toContain("doors.md");
			expect(listing).not.toContain("notes.txt");
			expect(manifest.knowledge.seedSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(listing).toContain("README.md");
			expect(listing).not.toContain("main.ts");
			expect(readdirSync(join(seed, "docs"))).toEqual(["doors.md"]);
		} finally {
			t.remove();
			rmSync(seed, { recursive: true });
		}
	}, 60_000);
});

test("a main loop that fails to open after its environment started cleans the environment up once and stops taking forks", async () => {
	const t = await simRuntime({ about: ABOUT });
	const storage = new MemoryStorage();
	let cleanups = 0;

	storage.scanTasks = async () => {
		throw new Error("the session store failed");
	};

	try {
		const opening = openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage,
			models: scriptedModel(() => []).models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			disabled: [],
			startEnv: async () => Object.assign(await hostEnv(t.runtime.layout.workspace), { cleanup: async () => void (cleanups += 1) }),
		});

		await expect(opening).rejects.toThrow("the session store failed");
		expect(cleanups).toBe(1);
		expect(await t.runtime.forks.start({ fork: "f", execution: "x", parent: "p", task: "t" })).toMatchObject({ error: { message: "the main conversation is not running" } });
	} finally {
		await t.stop();
	}
});

test("a main loop whose cleanup fails after a failed opening keeps both the opening's error and the failed cleanup step", async () => {
	const t = await simRuntime({ about: ABOUT });
	const storage = new MemoryStorage();

	storage.scanTasks = async () => {
		throw new Error("the session store failed");
	};

	try {
		const opening = openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage,
			models: scriptedModel(() => []).models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			disabled: [],
			startEnv: async () =>
				Object.assign(await hostEnv(t.runtime.layout.workspace), {
					cleanup: async () => {
						throw new Error("the environment would not stop");
					},
				}),
		});

		await expect(opening).rejects.toBeInstanceOf(MainLoopNotOpened);
		await expect(opening).rejects.toMatchObject({ message: "the session store failed", failures: [{ step: "environment", message: "the environment would not stop" }] });
	} finally {
		await t.stop();
	}
});

test("the system prompts of the main conversation and of a task child name /work/wiki only in a run that has the wiki, and are the same otherwise", () => {
	const sentence = ` ${WIKI_POINTER}`;

	expect(systemPrompt("lamo")).not.toContain("/work/wiki");
	expect(subagentPrompt("lamo")).not.toContain("/work/wiki");
	expect(systemPrompt("lamo", undefined, { wiki: true })).toContain(sentence);
	expect(systemPrompt("lamo", undefined, { wiki: true }).replace(sentence, "")).toBe(systemPrompt("lamo"));
	expect(subagentPrompt("lamo", { wiki: true })).toContain(sentence);
	expect(subagentPrompt("lamo", { wiki: true }).replace(sentence, "")).toBe(subagentPrompt("lamo"));
});
