import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { Result } from "better-result";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord";
import { connect } from "../../mcsdk/src/client.ts";
import { reflexMember } from "../../mcsdk/src/reflex.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { createRunSpend, meteredBy, type RunSpend } from "../src/spend.ts";
import { hostEnv, simRun, simRuntime, readTrace, testerSays } from "./support.ts";

const until = async (predicate: () => boolean) => {
	const deadline = performance.now() + 10000;

	while (!predicate() && performance.now() < deadline) await Bun.sleep(10);
	expect(predicate()).toBe(true);
};

test("reflex follows typed choices on the caller's SDK, holds through a slow decision, hands back and leaves control with the caller", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();
		let calls = 0;

		const reflex = reflexMember(sdk.core, {
			decide: async (args) => {
				calls++;

				if (calls === 2) {
					await Bun.sleep(1300);
					expect(run.sim.heldKeys).toContain("forward");
				}

				const choice = calls === 1 ? "forward-medium" : "ask-main";

				if (!(choice in args.choices)) throw new Error("missing choice");

				// SAFETY: the scripted choice is checked against the supplied choices above.
				return Result.ok({ choice, probabilities: {} }) as Awaited<ReturnType<typeof sdk.ai.decide<typeof args.choices>>>;
			},
		});

		expect(await reflex.run({ instruction: "walk", maxMs: 5000 })).toEqual(Result.ok({ ended: "handed-back", reason: "unsure" }));
		expect(run.sim.heldKeys).toEqual([]);
		expect(await sdk.core.control.status()).toEqual(Result.ok({ held: true }));
	} finally {
		await run.stop();
	}
});

test("a reflex drive is one unbroken hold, so walking does not stutter between renewals", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();
		const moves: number[] = [];
		const core = { ...sdk.core, move: (args: Parameters<typeof sdk.core.move>[0]) => (moves.push(args.durationMs), sdk.core.move(args)) };

		const reflex = reflexMember(core, {
			decide: async (args) => {
				const choice = "forward-medium";

				if (!(choice in args.choices)) throw new Error("missing choice");

				// SAFETY: the scripted choice is checked against the supplied choices above.
				return Result.ok({ choice, probabilities: {} }) as Awaited<ReturnType<typeof sdk.ai.decide<typeof args.choices>>>;
			},
		});

		expect(await reflex.run({ instruction: "walk", maxMs: 2500 })).toEqual(Result.ok({ ended: "expired" }));
		expect(moves).toHaveLength(1);
	} finally {
		await run.stop();
	}
});

test("losing control during a reflex drive cancels it and releases held input", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);

		await sdk.core.takeControl({ onPreempted: "return" });

		const reflex = reflexMember(sdk.core, {
			decide: async (args) => {
				const choice = "forward-medium";

				if (!(choice in args.choices)) throw new Error("missing choice");

				// SAFETY: the scripted choice is checked against the supplied choices above.
				return Result.ok({ choice, probabilities: {} }) as Awaited<ReturnType<typeof sdk.ai.decide<typeof args.choices>>>;
			},
		});

		const running = reflex.run({ instruction: "walk", maxMs: 5000 });

		await until(() => run.sim.heldKeys.includes("forward"));
		await run.control();
		expect(await running).toEqual(Result.ok({ ended: "cancelled" }));
		expect(run.sim.heldKeys).toEqual([]);
	} finally {
		await run.stop();
	}
});

test("unknown fork tools are rejected as BadArgument before a fork starts", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);
		const result = await sdk.ai.fork({ task: "inspect", tools: ["unknown_tool"] });

		expect(result).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
	} finally {
		await run.stop();
	}
});

test("reflex expiry and cancellation do not dispatch a late model answer", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		const reflex = reflexMember(sdk.core, {
			decide: async () => {
				await Bun.sleep(300);

				return Result.err({ kind: "ModelError", message: "late" });
			},
		});

		expect(await reflex.run({ instruction: "walk", maxMs: 30 })).toEqual(Result.ok({ ended: "expired" }));
		const abort = new AbortController();
		const running = reflex.run({ instruction: "walk", maxMs: 5000, signal: abort.signal });
		abort.abort();
		expect(await running).toEqual(Result.ok({ ended: "cancelled" }));
		await Bun.sleep(350);
		expect(run.lines().filter((line) => line.name === "move")).toEqual([]);
	} finally {
		await run.stop();
	}
});

test("SDK ai.fork sees committed main history, returns through fork.answer, and cannot change control", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-test", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: string[] = [];
	let denied = false;
	let answered = false;

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const text = JSON.stringify(ctx.messages);
		requests.push(text);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult") {
			denied = text.includes("ToolDisabled");
			answered = true;

			return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "the context says walnut" })], { stopReason: "toolUse" });
		}

		if (text.includes("fork-task")) return fauxAssistantMessage([fauxToolCall("bash", { command: "say bad" }), fauxToolCall("write", { path: "bad.ts", content: "bad" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("walnut remembered"));
	};

	faux.setResponses([respond]);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-test", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv: () => hostEnv(run.runtime.layout.workspace),
		disabled: ["edit"],
	});

	try {
		await loop.deliver(testerSays("remember walnut"));
		await until(() => requests.length > 0);
		await Bun.sleep(100);
		const sdk = connect(run.runtime.layout.socket);

		await sdk.core.takeControl();
		expect(await sdk.ai.fork({ task: "fork-task" })).toEqual(Result.ok("the context says walnut"));
		expect(answered && denied).toBe(true);
		expect(requests.filter((text) => text.includes("fork-task")).every((text) => text.includes("remember walnut"))).toBe(true);
		expect(existsSync(join(run.runtime.layout.workspace, "bad.ts"))).toBe(false);
		expect(run.sim.chat.sent).toEqual([]);
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.name === "control.take").length).toBe(1);
		expect(readTrace(run.runtime.layout.trace).some((line) => line.name === "fork.answer")).toBe(true);
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("a fork with a schema answers JSON that fits it, objects closed: an answer that does not fit is a tool error naming where, and the fork answers again", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-schema", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();

	const answers: JsonValue[] = [
		{ logs: 3, at: { x: 1 }, extra: true },
		{ logs: 3, at: { x: 1, y: 2 } },
		{ logs: 3, at: { x: 1 } },
	];

	const refusals: string[] = [];

	models.setProvider(faux.provider);

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult" && last.toolName === "fork_answer") refusals.push(JSON.stringify(last.content));

		if (JSON.stringify(ctx.messages).includes("schema-fork-task")) return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: answers[refusals.length] ?? null })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-schema", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv: () => hostEnv(run.runtime.layout.workspace),
		disabled: [],
	});

	const schema = { type: "object", properties: { logs: { type: "integer" }, at: { type: "object", properties: { x: { type: "integer" } }, required: ["x"] } }, required: ["logs", "at"] };

	try {
		await loop.deliver(testerSays("hello"));
		await Bun.sleep(100);
		const sdk = connect(run.runtime.layout.socket);

		expect(await sdk.ai.fork({ task: "schema-fork-task", schema })).toEqual(Result.ok({ logs: 3, at: { x: 1 } }));
		expect(refusals.map((refusal) => /at (\/\S+):/.exec(refusal)?.[1])).toEqual(["/extra", "/at/y"]);
		expect(await sdk.ai.fork({ task: "loose", schema: { type: "object", properties: { logs: { type: "integer" } } } })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("a fork whose answers keep missing its schema ends after three with ModelError, and its environment is cleaned up; one that answers in time is taken", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-retries", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	const attempts = { never: 0, late: 0 };
	let cleaned = 0;

	models.setProvider(faux.provider);

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);

		const task = (["never", "late"] as const).find((name) =>
			JSON.stringify(
				ctx.messages[
					ctx.messages.length -
						1 -
						ctx.messages
							.slice()
							.reverse()
							.findIndex((message) => message.role === "user")
				],
			).includes(`${name}-task`),
		);

		if (task === undefined) return fauxAssistantMessage(fauxText("ready"));
		attempts[task] += 1;
		const fits = task === "late" && attempts[task] === 3;

		return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: fits ? { logs: 3 } : { logs: "three" } })], { stopReason: "toolUse" });
	};

	faux.setResponses([respond]);

	const startForkEnv = async () => {
		const env = await hostEnv(run.runtime.layout.workspace);
		const cleanup = env.cleanup.bind(env);

		return Object.assign(env, {
			cleanup: async (...args: Parameters<typeof cleanup>) => {
				cleaned += 1;

				return cleanup(...args);
			},
		});
	};

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-retries", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv,
		disabled: [],
	});

	const schema = { type: "object", properties: { logs: { type: "integer" } }, required: ["logs"] };

	try {
		await loop.deliver(testerSays("hello"));
		await Bun.sleep(100);
		const sdk = connect(run.runtime.layout.socket);

		expect(await sdk.ai.fork({ task: "never-task", schema })).toMatchObject({ status: "error", error: { kind: "ModelError", message: expect.stringContaining("3 answers") } });
		await Bun.sleep(200);
		expect(attempts.never).toBe(3);
		expect(cleaned).toBe(1);
		expect(await sdk.ai.fork({ task: "late-task", schema })).toEqual(Result.ok({ logs: 3 }));
		expect(attempts.late).toBe(3);
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("a fork runs selected bash without blocking the caller's awaiting execution", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-bash", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	let result = "";

	models.setProvider(faux.provider);

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult") {
			result = JSON.stringify(last);

			return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "computed" })], { stopReason: "toolUse" });
		}

		if (JSON.stringify(ctx.messages).includes("compute-task")) return fauxAssistantMessage([fauxToolCall("bash", { command: "printf 42 > fork-result; cat fork-result" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-bash", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv: () => hostEnv(run.runtime.layout.workspace),
		disabled: [],
	});

	try {
		await loop.deliver(testerSays("hello"));
		const sdk = connect(run.runtime.layout.socket);
		const reply = await sdk.ai.fork({ task: "compute-task", tools: ["bash"] });

		expect(reply).toEqual(Result.ok("computed"));
		expect(result).toContain("42");
		expect(readFileSync(join(run.runtime.layout.workspace, "fork-result"), "utf8")).toBe("42");
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("ending the caller cancels a pending fork and releases its broker slot", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-cancel", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();

	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage(fauxText("ready")),
		async (_ctx, options) => {
			await new Promise<void>((resolve) => {
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});

			return fauxAssistantMessage(fauxText("aborted"), { stopReason: "aborted" });
		},
	]);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-cancel", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv: () => hostEnv(run.runtime.layout.workspace),
		disabled: [],
	});

	try {
		await loop.deliver(testerSays("hello"));
		await Bun.sleep(100);
		run.write("fork.ts", 'import { mcsdk } from "mcsdk"; await mcsdk.core.takeControl(); await mcsdk.ai.fork({ task: "wait" });');
		const caller = Bun.spawn([process.execPath, "run", "fork.ts"], { cwd: run.runtime.layout.workspace, env: { ...process.env, MCSDK_BROKER: run.runtime.layout.socket } });

		await until(() => readTrace(run.runtime.layout.trace).some((line) => line.name === "control.take"));
		await Bun.sleep(300);
		caller.kill("SIGKILL");
		await until(() => readTrace(run.runtime.layout.trace).some((line) => line.name === "ai.fork"));
		expect(readTrace(run.runtime.layout.trace).find((line) => line.name === "ai.fork")?.status).toBe("refused");
		expect(run.sim.heldKeys).toEqual([]);
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("property: an already-cancelled reflex cannot dispatch any move for any valid duration", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		await hegel.testAsync(
			async (tc) => {
				const maxMs = tc.draw(gs.integers({ minValue: 0, maxValue: 100000 }));
				const signal = AbortSignal.abort();

				expect(await sdk.reflex.run({ instruction: "walk", maxMs, signal })).toEqual(Result.ok({ ended: "cancelled" }));
			},
			{ testCases: 10 },
		);
		expect(run.lines().some((line) => line.name === "move" || line.name === "ai.decide")).toBe(false);
	} finally {
		await run.stop();
	}
});

for (const disableRead of [false, true])
	test(`fork file tools edit shared files and ${disableRead ? "inherit disabled" : "read"} images`, async () => {
		const run = await simRuntime();
		const faux = fauxProvider({ provider: "fork-files", models: [{ id: "faux", input: ["text", "image"] }] });
		const models = createModels();
		const results: ToolResultMessage[] = [];
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3foAAAAASUVORK5CYII=", "base64");

		models.setProvider(faux.provider);
		writeFileSync(join(run.runtime.layout.workspace, "crop.png"), png);

		const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
			faux.appendResponses([respond]);
			const last = ctx.messages.at(-1);

			if (last?.role === "toolResult") {
				results.push(last);

				if (results.length === 1) return fauxAssistantMessage([fauxToolCall("edit", { path: "note", oldText: "walnut", newText: "oak" })], { stopReason: "toolUse" });

				if (results.length === 2) return fauxAssistantMessage([fauxToolCall("read", { path: "crop.png" })], { stopReason: "toolUse" });

				return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "done" })], { stopReason: "toolUse" });
			}

			if (JSON.stringify(ctx.messages).includes("file-task")) return fauxAssistantMessage([fauxToolCall("write", { path: "note", content: "walnut" })], { stopReason: "toolUse" });

			return fauxAssistantMessage(fauxText("ready"));
		};

		faux.setResponses([respond]);

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: run.runtime,
			storage: new MemoryStorage(),
			models,
			model: { provider: "fork-files", modelId: "faux" },
			alias: "main",
			instructions: "Play.",
			startEnv: () => hostEnv(run.runtime.layout.workspace),
			startForkEnv: () => hostEnv(run.runtime.layout.workspace),
			disabled: disableRead ? ["read"] : [],
		});

		try {
			await loop.deliver(testerSays("hello"));
			const sdk = connect(run.runtime.layout.socket);

			expect(await sdk.ai.fork({ task: "file-task", tools: ["read", "write", "edit"] })).toEqual(Result.ok("done"));
			expect(readFileSync(join(run.runtime.layout.workspace, "note"), "utf8")).toBe("oak");
			expect(results[0]?.isError).toBe(false);
			expect(results[1]?.isError).toBe(false);
			expect(results[2]?.isError).toBe(disableRead);

			if (disableRead) {
				expect(JSON.stringify(results[2]?.content)).toContain("ToolDisabled");
				expect(results[2]?.content.some((block) => block.type === "image")).toBe(false);
			} else expect(results[2]?.content).toContainEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
		} finally {
			await loop.stop();
			await run.stop();
		}
	}, 30000);

test("a fork's turns count against the run's spend cap and are refused once it is reached, as the main conversation's are", async () => {
	const run = await simRuntime();
	const spend = createRunSpend(100);
	const asked: number[] = [];
	const watched: RunSpend = { ...spend, begin: (reserveUsd) => (asked.push(reserveUsd), spend.begin(reserveUsd)) };
	const faux = fauxProvider({ provider: "fork-spend", models: [{ id: "faux", input: ["text"], maxTokens: 100, cost: { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 } }] });
	const models = createModels();
	models.setProvider(meteredBy(faux.provider, watched));
	const forkRequests: string[] = [];

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const text = JSON.stringify(ctx.messages);

		if (text.includes("fork-task")) forkRequests.push(text);

		return text.includes("fork-task") ? fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "done" })], { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);

	const loop = await openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: null,
		objective: "Make a crafting table.",
		runtime: run.runtime,
		storage: new MemoryStorage(),
		models,
		model: { provider: "fork-spend", modelId: "faux" },
		alias: "main",
		instructions: "Play.",
		startEnv: () => hostEnv(run.runtime.layout.workspace),
		startForkEnv: () => hostEnv(run.runtime.layout.workspace),
		disabled: [],
	});

	try {
		await loop.deliver(testerSays("hello"));
		await until(() => asked.length > 0);
		const beforeFork = asked.length;
		const sdk = connect(run.runtime.layout.socket);

		await sdk.core.takeControl();
		expect((await sdk.ai.fork({ task: "fork-task" })).isOk()).toBe(true);
		expect(asked.length).toBeGreaterThan(beforeFork);

		spend.begin(0)?.(100);
		const sent = forkRequests.length;

		expect((await sdk.ai.fork({ task: "fork-task" })).isErr()).toBe(true);
		expect(forkRequests).toHaveLength(sent);
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);
