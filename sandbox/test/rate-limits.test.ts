import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Static } from "typebox";
import { systemClock } from "../src/bridge/clock.ts";
import { playTime } from "../src/bridge/play-time.ts";
import { VirtualClock } from "./sim/virtual-clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { imageRef } from "../src/launcher.ts";
import { runAgent } from "../src/agent.ts";
import { AiConfig, configuredAiOptions } from "../src/ai-config.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { type PauseLine, parsePauseLine, runRateLimits } from "../src/rate-limits.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { messageText } from "../src/records.ts";
import type { Runtime } from "../src/runtime.ts";
import { hostEnv, hostUnshare, rawExecution, readTrace, SIM_SET, simRun, simRuntime, tempRun, testerSays } from "./support.ts";

/** One Anthropic messages stream answering `text` and ending the turn. */
const answer = (text: string): Response =>
	new Response(
		[
			{
				type: "message_start",
				message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);

/** A model service that answers the next `refusals` requests with `status` and `Retry-After: retryAfter`, and every other one with text, each after `delayMs`. */
const scriptedService = () => {
	const script = { refusals: 0, status: 429, retryAfter: "1", delayMs: 0, stallBody: false };

	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			await request.text();
			await Bun.sleep(script.delayMs);

			if (script.stallBody)
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {"));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);

			if (script.refusals <= 0) return answer("ok");
			script.refusals -= 1;

			return new Response("busy", { status: script.status, headers: { "retry-after": script.retryAfter } });
		},
	});

	return { script, env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`, ANTHROPIC_API_KEY: "test-key" }, stop: () => server.stop(true) };
};

const AI_CONFIG = { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } } satisfies Static<typeof AiConfig>;

const pauseLines = (file: string): PauseLine[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => parsePauseLine(line).unwrap())
		: [];

const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

/** An execution that takes control and walks in short holds until stopped, noting how each move came back. */
const walker = (socket: string) => {
	const sdk = connect(socket);
	const moves: string[] = [];
	let walking = true;

	const walked = (async () => {
		await sdk.core.takeControl();

		while (walking) {
			const moved = await sdk.core.move({ forward: 1, strafe: 0, durationMs: 100 });

			moves.push(moved.isOk() ? "ok" : moved.error.kind);

			if (moved.isErr()) await Bun.sleep(50);
		}
	})();

	return {
		moves,
		printed: () => moves.join("\n"),
		stop: async () => {
			walking = false;
			await walked;
		},
	};
};

test("a main-loop call answered 429 then 200 pauses the run: the walking execution loses control and its keys until the wait ends, then gets both back, and the pause is written for the evaluator", async () => {
	const service = scriptedService();
	const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });

	try {
		const { runtime } = t;
		const ai = runtime.ai;

		if (ai === null || ai.aliases.main?.kind !== "llm") throw new Error("no main alias");
		const walking = walker(runtime.layout.socket);
		const { printed } = walking;

		await until(() => t.sim.heldKeys.includes("forward"));
		service.script.refusals = 1;

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime,
			storage: new MemoryStorage(),
			models: ai.models,
			model: { provider: ai.aliases.main.target.provider, modelId: ai.aliases.main.target.id },
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(runtime.layout.workspace),
			disabled: [],
		});

		await loop.deliver(testerSays("go"));
		await until(() => pauseLines(runtime.layout.rateLimits).length > 0);
		await until(() => printed().includes("NoControl"));
		const whilePaused = pauseLines(runtime.layout.rateLimits);
		await until(() => !t.sim.heldKeys.includes("forward"), 500);
		expect(whilePaused).toEqual([expect.objectContaining({ kind: "rate-limit-wait", service: "main-loop", status: 429, wait_ms: 1000, retry_after_ms: 1000 })]);
		await until(() => pauseLines(runtime.layout.rateLimits).length === 2);
		await until(() => printed().slice(printed().lastIndexOf("NoControl")).includes("ok"));
		await until(() => readTrace(runtime.layout.trace).some((line) => line.kind === "turn"));
		await loop.stop();
		await walking.stop();

		expect(pauseLines(runtime.layout.rateLimits)[1]).toMatchObject({ kind: "rate-limit-resume", paused_ms: expect.any(Number) });
		expect(
			readTrace(runtime.layout.trace)
				.filter((line) => line.kind === "turn")
				.map((line) => [line.status, line.attrs.error]),
		).toEqual([["ok", null]]);
	} finally {
		await t.stop();
		service.stop();
	}
});

test("a wait is written only once control is held back and the holder's keys are released, however long releasing them takes", async () => {
	const service = scriptedService();
	const t = await simRuntime({ aiConfig: AI_CONFIG, env: service.env });

	try {
		const { runtime } = t;
		const ai = runtime.ai;

		if (ai === null || ai.aliases.main?.kind !== "llm") throw new Error("no main alias");
		const walking = walker(runtime.layout.socket);

		await until(() => t.sim.heldKeys.includes("forward"));
		const revoke = t.sim.revoke.bind(t.sim);
		let revoked = false;

		t.sim.revoke = async (...args) => {
			await Bun.sleep(400);
			const receipt = await revoke(...args);

			revoked = true;

			return receipt;
		};

		service.script.refusals = 1;
		const answered = ai.models.completeSimple(ai.aliases.main.target, { messages: [{ role: "user", content: "go", timestamp: Date.now() }] });

		await until(() => pauseLines(runtime.layout.rateLimits).length > 0);
		expect({ revoked, forward: t.sim.heldKeys.includes("forward") }).toEqual({ revoked: true, forward: false });
		expect((await answered).stopReason).toBe("stop");
		await walking.stop();
	} finally {
		await t.stop();
		service.stop();
	}
});

test("a pause that cannot hold input back is given up on at its first wait, and no wait is written", async () => {
	const service = scriptedService();
	const run = tempRun("pause-test-");
	let gaveUp = 0;
	const { fetchAs } = runRateLimits(run.layout.rateLimits, { pause: async () => false, resume: async () => undefined, giveUp: () => void (gaveUp += 1) });

	service.script.refusals = 1;

	try {
		expect((await fetchAs("probe", { attemptMs: 10_000 })(service.env.ANTHROPIC_BASE_URL)).status).toBe(200);
		expect(gaveUp).toBe(1);
		expect(pauseLines(run.layout.rateLimits)).toEqual([expect.objectContaining({ kind: "rate-limit-give-up", service: "probe", status: 429 })]);
	} finally {
		run.remove();
		service.stop();
	}
});

test("each attempt of a main-loop call has its own time limit, which the waits between attempts do not count", async () => {
	const service = scriptedService();
	const run = tempRun("pause-test-");
	const { fetchAs } = runRateLimits(run.layout.rateLimits, { pause: async () => true, resume: async () => undefined, giveUp: () => undefined });
	const ai = configuredAiOptions(AI_CONFIG, run.layout.records, fetchAs, service.env, 1500);
	const main = ai.aliases.main;

	const ask = async () => {
		if (main?.kind !== "llm") throw new Error("no main alias");

		return (await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "go", timestamp: Date.now() }] })).stopReason;
	};

	try {
		service.script.refusals = 2;
		expect(await ask()).toBe("stop");
		expect(pauseLines(run.layout.rateLimits).map((line) => line.kind)).toEqual(["rate-limit-wait", "rate-limit-resume", "rate-limit-wait", "rate-limit-resume"]);
		service.script.delayMs = 2000;
		expect(await ask()).toBe("error");
	} finally {
		run.remove();
		service.stop();
	}
});

test("a main-loop model call ends when the service stalls mid-body", async () => {
	const service = scriptedService();
	const run = tempRun("body-deadline-test-");
	const { fetchAs } = runRateLimits(run.layout.rateLimits, { pause: async () => true, resume: async () => undefined, giveUp: () => undefined });
	const ai = configuredAiOptions(AI_CONFIG, run.layout.records, fetchAs, service.env, 100);
	const main = ai.aliases.main;

	try {
		if (main?.kind !== "llm") throw new Error("no main alias");
		service.script.stallBody = true;
		const result = await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "go", timestamp: Date.now() }] });

		expect(result.stopReason).toBe("error");
		service.script.stallBody = false;
		expect((await ai.models.completeSimple(main.target, { messages: [{ role: "user", content: "go", timestamp: Date.now() }] })).stopReason).toBe("stop");
	} finally {
		run.remove();
		service.stop();
	}
}, 2000);

const agentRun = (env: Record<string, string>, seconds: number, maxPauseMs: number) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-test-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });

	void sim.start();

	return {
		root,
		ran: runAgent({
			runsRoot: root,
			run: "run-1",
			image: imageRef("unused.test/image:1").unwrap(),
			port: sim,
			clock: systemClock,
			aiConfig: AI_CONFIG,
			env,
			unshare: hostUnshare,
			rateLimitPolicy: { firstWaitMs: 100, maxWaitMs: 1000, maxPauseMs },
			objective: "wait",
			model: "main",
			seconds,
			set: SIM_SET,
			disabled: [],
			spendCapUsd: 10,
			startEnv: (layout) => hostEnv(layout.workspace),
		}),
		remove: () => {
			sim.stop();
			rmSync(root, { recursive: true, force: true });
		},
	};
};

test("the agent's time cap stands still while the run is paused", async () => {
	const service = scriptedService();
	const run = agentRun(service.env, 1, 60_000);

	service.script.refusals = 1;
	service.script.retryAfter = "2";

	try {
		const start = performance.now();
		const { outcome, layout } = (await run.ran).unwrap();

		expect(outcome).toMatchObject({ ended: "time" });
		expect(performance.now() - start).toBeGreaterThan(2900);
		expect(pauseLines(layout.rateLimits).map((line) => line.kind)).toEqual(["rate-limit-wait", "rate-limit-resume"]);
	} finally {
		run.remove();
		service.stop();
	}
});

test("a wait past the pause bound ends the agent's run as rate-limited, with no resume", async () => {
	const service = scriptedService();
	const run = agentRun(service.env, 60, 300);

	service.script.refusals = 1_000;
	service.script.status = 529;
	service.script.retryAfter = "5";

	try {
		const { outcome, layout } = (await run.ran).unwrap();

		expect(outcome).toMatchObject({ ended: "rate-limited" });
		expect(pauseLines(layout.rateLimits)).toEqual([
			expect.objectContaining({ kind: "rate-limit-wait", service: "main-loop", status: 529, wait_ms: 300 }),
			expect.objectContaining({ kind: "rate-limit-give-up", service: "main-loop", status: 529 }),
		]);
		expect(JSON.parse(readFileSync(layout.manifest, "utf8")).outcome).toMatchObject({ ended: "rate-limited" });
	} finally {
		run.remove();
		service.stop();
	}
});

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

			t.sim.chat.arrive("aditya", "one");
			await Bun.sleep(300);
			t.sim.chat.arrive("aditya", "two");
			await Bun.sleep(300);
			expect(main.requests).toEqual([]);
			expect(await generated).toMatchObject({ status: "ok" });
			await until(() => main.requests.flatMap((request) => request.heard).length === 2);
			const resumedAt = lineAt(t.runtime.layout.rateLimits, "rate-limit-resume");

			expect(main.requests.every((request) => request.at >= resumedAt)).toBe(true);
			expect(main.requests.flatMap((request) => request.heard)).toEqual(
				["one", "two"].map((text) => expect.stringMatching(new RegExp(`^\\[[\\d:]{8} UTC, 0:0(0:59|1:00) elapsed\\] Chat from aditya: ${text}$`))),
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
			t.sim.chat.arrive("aditya", "one");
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
			await loop.deliver({ kind: "chat", event: { kind: "chat", seq: 1, time: new Date(Date.now() - 130_000).toISOString(), sender: "aditya", own: false, text: "before the pause" } });
			await until(() => main.requests.length === 1);
			expect(main.requests[0]?.heard).toEqual([expect.stringMatching(/^\[[\d:]{8} UTC, 0:0(0:59|1:00) elapsed\] Chat from aditya: before the pause$/)]);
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

type Step = { kind: "take" | "release"; who: number } | { kind: "pause" | "resume" };

test("only the last execution that took control and did not release it holds it, and none while the run is paused", async () => {
	const run = await simRun();

	try {
		const executions = await Promise.all([0, 1, 2].map(() => rawExecution(run.layout.socket)));
		let asked = 0;
		const ask = (who: number, kind: string) => executions[who]?.send({ id: `r${++asked}`, kind });

		await hegel.testAsync(
			async (tc) => {
				const steps: Step[] = tc.draw(
					gs.arrays(
						gs.oneOf(
							gs.sampledFrom(["pause", "resume"] as const).map((kind): Step => ({ kind })),
							gs.tuples(gs.sampledFrom(["take", "release"] as const), gs.integers({ minValue: 0, maxValue: 2 })).map(([kind, who]): Step => ({ kind, who })),
						),
						{ maxSize: 12 },
					),
				);

				let holder: number | null = null;
				let paused = false;

				await run.runtime({ kind: "control.resume" });

				for (const who of [0, 1, 2]) await ask(who, "control.release");

				for (const step of steps) {
					if ("who" in step) {
						await ask(step.who, `control.${step.kind}`);

						if (step.kind === "take") holder = step.who;
						else if (holder === step.who) holder = null;
					} else {
						await run.runtime({ kind: `control.${step.kind}` });
						paused = step.kind === "pause";
					}

					// SAFETY: the broker answers control.status with whether the execution holds control.
					const held = await Promise.all([0, 1, 2].map(async (who) => ((await ask(who, "control.status"))?.result as { held: boolean } | undefined)?.held));

					expect(held).toEqual([0, 1, 2].map((who) => !paused && holder === who));
				}
			},
			{ testCases: 40 },
		);
	} finally {
		await run.stop();
	}
});
