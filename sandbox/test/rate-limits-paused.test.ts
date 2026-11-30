import { describe, expect, test } from "bun:test";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { playTime } from "../src/bridge/play-time.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { type PauseLine } from "../src/rate-limits.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { messageText } from "../src/records.ts";
import type { Runtime } from "../src/runtime.ts";
import { hostEnv, readTrace, simRuntime, testerSays } from "./support.ts";
import { scriptedService, AI_CONFIG, pauseLines, until } from "./rate-limits-support.ts";

const FAUX_MAIN = { provider: "faux-main", modelId: "faux" } as const;

/** The main loop's model on the faux provider: `reply` answers the user messages since its last reply, and after tool results it answers "ok". It keeps when each request came and what it heard. */
const fauxMain = (reply: (heard: string[]) => AssistantMessage | Promise<AssistantMessage>) => {
	const faux = fauxProvider({ provider: FAUX_MAIN.provider, models: [{ id: FAUX_MAIN.modelId }] });
	const requests: { at: number; heard: string[] }[] = [];

	const respond = async (context: TranscriptContext): Promise<AssistantMessage> => {
		faux.appendResponses([respond]);
		const fresh = context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1);
		const heard = fresh.flatMap((message) => (message.role === "user" ? [messageText(message.content)] : []));

		requests.push({ at: Date.now(), heard });

		return fresh.some((message) => message.role === "toolResult") ? fauxAssistantMessage(fauxText("ok")) : reply(heard);
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, requests };
};

const openFaux = (runtime: Runtime, main: ReturnType<typeof fauxMain>, playedMs = () => 0) =>
	openMainLoop({
		playedMs,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime,
		storage: new MemoryStorage(),
		models: main.models,
		model: FAUX_MAIN,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(runtime.layout.workspace),
		disabled: [],
	});

/** Pauses the run with a call of agent code on the `main` alias that the service refuses once, for `retryAfter` seconds; resolves once the run is paused, with the call in progress. */
const aiRoutePause = async (runtime: Runtime, service: ReturnType<typeof scriptedService>, retryAfter = "2") => {
	service.script.refusals = 1;
	service.script.retryAfter = retryAfter;
	const generated = connect(runtime.layout.socket).ai.generate({ model: "main", prompt: "hi" });

	await until(() => runtime.pause.paused());

	return { generated };
};

const lineAt = (file: string, kind: PauseLine["kind"]): number => Date.parse(pauseLines(file).find((line) => line.kind === kind)?.t ?? "");

describe("the main conversation while the run is paused", () => {
	test("an ai-route pause holds a new main turn until the resume; the chat that came meanwhile goes in after it, in order, each message stamped with its own time", async () => {
		const service = scriptedService();
		const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });
		const main = fauxMain(() => fauxAssistantMessage(fauxText("ok")));
		const loop = await openFaux(t.runtime, main, () => 60_000);

		try {
			const { generated } = await aiRoutePause(t.runtime, service);

			t.sim.chat.arrive("alex", "one");
			await Bun.sleep(300);
			t.sim.chat.arrive("alex", "two");
			await Bun.sleep(300);
			expect(main.requests).toEqual([]);
			expect(await generated).toMatchObject({ status: "ok" });
			await until(() => main.requests.flatMap((request) => request.heard).length === 2);
			const resumedAt = lineAt(t.runtime.layout.rateLimits, "rate-limit-resume");

			expect(main.requests.every((request) => request.at >= resumedAt)).toBe(true);
			expect(main.requests.flatMap((request) => request.heard)).toEqual(
				["one", "two"].map((text) => expect.stringMatching(new RegExp(`^\\[[\\d:]{8} UTC, 0:0(0:59|1:00) elapsed\\] Chat from alex: ${text}$`))),
			);
		} finally {
			await loop.stop();
			await t.stop();
			service.stop();
		}
	});

	test("a main turn still waiting for its reply when the run stops is a span with status aborted and its latency so far", async () => {
		const service = scriptedService();
		const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });
		const reply = Promise.withResolvers<AssistantMessage>();
		const main = fauxMain(() => reply.promise);
		const loop = await openFaux(t.runtime, main);

		try {
			t.sim.chat.arrive("alex", "one");
			await until(() => main.requests.length === 1);
			await Bun.sleep(300);
			const stopping = loop.stop();

			await Bun.sleep(1500);
			reply.resolve(fauxAssistantMessage(fauxText("too late")));
			await stopping;

			const turns = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn");

			expect(turns).toHaveLength(1);
			expect(turns[0]).toMatchObject({ name: "main", status: "aborted", attrs: { stopReason: "aborted" } });
			expect(Date.parse(turns[0]?.end ?? "") - Date.parse(turns[0]?.start ?? "")).toBeGreaterThanOrEqual(300);
			expect(turns[0]?.attrs).toMatchObject({ latencyMs: expect.any(Number) });
		} finally {
			await t.stop();
			service.stop();
		}
	});

	test("an event that waited through a pause before it went in is stamped with the time played when it happened, not that less the pause", async () => {
		const clock = new VirtualClock();
		const limit = playTime(3_600_000, clock, () => {});

		limit.start();
		await clock.advance(60_000);
		limit.pause();
		await clock.advance(120_000);
		limit.resume();
		await clock.advance(10_000);
		const t = await simRuntime({});
		const main = fauxMain(() => fauxAssistantMessage(fauxText("ok")));
		const loop = await openFaux(t.runtime, main, limit.playedMs);

		try {
			await loop.deliver({ kind: "chat", event: { kind: "chat", seq: 1, time: new Date(Date.now() - 130_000).toISOString(), sender: "alex", own: false, text: "before the pause" } });
			await until(() => main.requests.length === 1);
			expect(main.requests[0]?.heard).toEqual([expect.stringMatching(/^\[[\d:]{8} UTC, 0:0(0:59|1:00) elapsed\] Chat from alex: before the pause$/)]);
		} finally {
			await loop.stop();
			await t.stop();
		}
	});

	test("a reply in progress when the run pauses gets its answer, and its tool calls wait for the resume", async () => {
		const service = scriptedService();
		const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });
		let repliedAt = 0;

		const main = fauxMain(async () => {
			await aiRoutePause(t.runtime, service);
			repliedAt = Date.now();

			return fauxAssistantMessage([fauxToolCall("bash", { command: "echo ran" })], { stopReason: "toolUse" });
		});

		const loop = await openFaux(t.runtime, main);

		try {
			await loop.deliver(testerSays("go"));
			await until(() => main.requests.length === 2 && pauseLines(t.runtime.layout.rateLimits).length === 2);
			const resumedAt = lineAt(t.runtime.layout.rateLimits, "rate-limit-resume");
			const calls = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "tool-call");

			expect(repliedAt).toBeLessThan(resumedAt);
			expect(calls.map((line) => [line.name, line.status])).toEqual([["bash", "ok"]]);
			expect(Date.parse(calls[0]?.start ?? "")).toBeGreaterThanOrEqual(resumedAt);
		} finally {
			await loop.stop();
			await t.stop();
			service.stop();
		}
	});
});

describe("a fork while the run is paused", () => {
	const forkModel = (onFirstReply?: () => Promise<void>) => {
		const faux = fauxProvider({ provider: "faux-fork", models: [{ id: "faux" }] });
		const requests: { at: number; forked: boolean }[] = [];

		const respond = async (context: TranscriptContext): Promise<AssistantMessage> => {
			faux.appendResponses([respond]);
			const forked = JSON.stringify(context.messages).includes("fork-task");
			const last = context.messages.at(-1);

			requests.push({ at: Date.now(), forked });

			if (!forked) return fauxAssistantMessage(fauxText("ready"));

			if (last?.role === "toolResult") return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "done" })], { stopReason: "toolUse" });
			await onFirstReply?.();

			return fauxAssistantMessage([fauxToolCall("bash", { command: "echo ran" })], { stopReason: "toolUse" });
		};

		faux.setResponses([respond]);
		const models = createModels();

		models.setProvider(faux.provider);

		return { models, requests: () => requests.filter((request) => request.forked) };
	};

	const openForking = (runtime: Runtime, models: ReturnType<typeof forkModel>["models"]) =>
		openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime,
			storage: new MemoryStorage(),
			models,
			model: { provider: "faux-fork", modelId: "faux" },
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(runtime.layout.workspace),
			startForkEnv: () => hostEnv(runtime.layout.workspace),
			disabled: [],
		});

	test("a fork asked during the pause makes no model call or tool call until the resume", async () => {
		const service = scriptedService();
		const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });
		const fork = forkModel();
		const loop = await openForking(t.runtime, fork.models);

		try {
			await loop.deliver(testerSays("go"));
			const { generated } = await aiRoutePause(t.runtime, service);
			const asked = connect(t.runtime.layout.socket).ai.fork({ task: "fork-task", tools: ["bash"] });

			await Bun.sleep(500);
			expect(fork.requests()).toEqual([]);
			expect(await generated).toMatchObject({ status: "ok" });
			expect(await asked).toMatchObject({ value: "done" });
			const resumedAt = lineAt(t.runtime.layout.rateLimits, "rate-limit-resume");

			expect(fork.requests().every((request) => request.at >= resumedAt)).toBe(true);
			expect(Date.parse(readTrace(t.runtime.layout.trace).find((line) => line.kind === "tool-call" && line.name === "bash")?.start ?? "")).toBeGreaterThanOrEqual(resumedAt);
		} finally {
			await loop.stop();
			await t.stop();
			service.stop();
		}
	});

	test("a fork's reply in progress when the run pauses gets its answer, and its tool call waits for the resume", async () => {
		const service = scriptedService();
		const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });
		let repliedAt = 0;

		const fork = forkModel(async () => {
			await aiRoutePause(t.runtime, service);
			repliedAt = Date.now();
		});

		const loop = await openForking(t.runtime, fork.models);

		try {
			await loop.deliver(testerSays("go"));
			expect(await connect(t.runtime.layout.socket).ai.fork({ task: "fork-task", tools: ["bash"] })).toMatchObject({ value: "done" });
			const resumedAt = lineAt(t.runtime.layout.rateLimits, "rate-limit-resume");
			const call = readTrace(t.runtime.layout.trace).find((line) => line.kind === "tool-call" && line.name === "bash");

			expect(repliedAt).toBeLessThan(resumedAt);
			expect(Date.parse(call?.start ?? "")).toBeGreaterThanOrEqual(resumedAt);
		} finally {
			await loop.stop();
			await t.stop();
			service.stop();
		}
	});
});
