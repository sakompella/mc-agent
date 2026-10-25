import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { connect } from "../../mcsdk/src/client.ts";
import { reflexMember } from "../../mcsdk/src/reflex.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { hostEnv, simRun, simRuntime, readTrace } from "./support.ts";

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

		const reflex = reflexMember(sdk.core, { query: async (args) => {
			calls++;

			if (calls === 2) {
				await Bun.sleep(1300);
				expect(run.sim.heldKeys).toContain("forward");
			}

			const choice = calls === 1 ? "forward-medium" : "ask-main";

			if (!(choice in args.choices)) throw new Error("missing choice");

			// SAFETY: the scripted choice is checked against the supplied choices above.
			return { ok: true, value: { choice, probabilities: {} } } as Awaited<ReturnType<typeof sdk.decision.query<typeof args.choices>>>;
		} });

		expect(await reflex.run({ instruction: "walk", maxMs: 5000 })).toEqual({ ok: true, value: { ended: "handed-back", reason: "unsure" } });
		expect(run.sim.heldKeys).toEqual([]);
		expect(await sdk.core.control.status()).toEqual({ ok: true, value: { held: true } });
	} finally { await run.stop(); }
});

test("losing control during a reflex drive cancels it and releases held input", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		const reflex = reflexMember(sdk.core, { query: async (args) => {
			const choice = "forward-medium";

			if (!(choice in args.choices)) throw new Error("missing choice");

			// SAFETY: the scripted choice is checked against the supplied choices above.
			return { ok: true, value: { choice, probabilities: {} } } as Awaited<ReturnType<typeof sdk.decision.query<typeof args.choices>>>;
		} });

		const running = reflex.run({ instruction: "walk", maxMs: 5000 });

		await until(() => run.sim.heldKeys.includes("forward"));
		await run.control();
		expect(await running).toEqual({ ok: true, value: { ended: "cancelled" } });
		expect(run.sim.heldKeys).toEqual([]);
	} finally { await run.stop(); }
});

test("unknown fork tools are rejected as BadArgument before a fork starts", async () => {
	const run = await simRun();

	try {
		const sdk = connect(run.layout.socket);
		const result = await sdk.mind.fork({ task: "inspect", tools: ["unknown_tool"] });

		expect(result).toMatchObject({ ok: false, error: { kind: "BadArgument" } });
	} finally { await run.stop(); }
});

test("reflex expiry and cancellation do not dispatch a late model answer", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		const reflex = reflexMember(sdk.core, { query: async () => {
			await Bun.sleep(300);

			return { ok: false, error: { kind: "ModelError", message: "late" } };
		} });

		expect(await reflex.run({ instruction: "walk", maxMs: 30 })).toEqual({ ok: true, value: { ended: "expired" } });
		const abort = new AbortController();
		const running = reflex.run({ instruction: "walk", maxMs: 5000, signal: abort.signal });
		abort.abort();
		expect(await running).toEqual({ ok: true, value: { ended: "cancelled" } });
		await Bun.sleep(350);
		expect(run.lines().filter((line) => line.name === "move")).toEqual([]);
	} finally { await run.stop(); }
});

test("SDK mind.fork sees committed main history, returns through fork.answer, and cannot change control", async () => {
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

		if (text.includes("fork-task")) return fauxAssistantMessage([fauxToolCall("bash", { command: "say bad" }), fauxToolCall("program_run", { program: "bad.ts" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("walnut remembered"));
	};

	faux.setResponses([respond]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-test", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: ["edit"] });

	try {
		await loop.deliver({ kind: "user", text: "remember walnut" });
		await until(() => requests.length > 0);
		await Bun.sleep(100);
		const result = await run.runtime.repl.eval({ code: 'const { mcsdk } = await import("mcsdk"); await mcsdk.mind.fork({ task: "fork-task" })', timeoutMs: 10000, takeControl: true, supersede: false, startedBy: null });
		expect(result.unwrap().result).toEqual({ ok: true, value: "the context says walnut" });
		expect(answered && denied).toBe(true);
		expect(requests.filter((text) => text.includes("fork-task")).every((text) => text.includes("remember walnut"))).toBe(true);
		expect(run.started.length).toBe(1);
		expect(run.sim.chat.sent).toEqual([]);
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.name === "control.take").length).toBe(1);
		expect(readTrace(run.runtime.layout.trace).some((line) => line.name === "fork.answer")).toBe(true);
	} finally { await loop.stop(); await run.stop(); }
}, 30000);


test("a fork cannot answer through parallel and must answer directly to end", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-parallel", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	let nestedResult: ToolResultMessage | undefined;

	models.setProvider(faux.provider);

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult" && last.toolName === "parallel") {
			nestedResult = last;

			return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "direct answer" })], { stopReason: "toolUse" });
		}

		if (JSON.stringify(ctx.messages).includes("parallel-fork-task")) return fauxAssistantMessage([fauxToolCall("parallel", { tool_uses: [{ recipient_name: "fork_answer", parameters: { answer: "must not return" } }] })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-parallel", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		await Bun.sleep(100);
		const reply = await run.runtime.repl.eval({ code: 'const { mcsdk } = await import("mcsdk"); await mcsdk.mind.fork({ task: "parallel-fork-task", tools: ["parallel"] })', timeoutMs: 10000, takeControl: false, supersede: false, startedBy: null });

		expect(reply.unwrap().result).toEqual({ ok: true, value: "direct answer" });
		expect(nestedResult?.isError).toBe(true);
		expect(JSON.stringify(nestedResult?.content)).toContain("tool_unavailable");
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.kind === "tool-call" && line.name === "fork_answer")).toHaveLength(1);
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
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-bash", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		const sdk = connect(run.runtime.layout.socket);
		const reply = await sdk.mind.fork({ task: "compute-task", tools: ["bash"] });

		expect(reply).toEqual({ ok: true, value: "computed" });
		expect(result).toContain("42");
		expect(readFileSync(join(run.runtime.layout.workspace, "fork-result"), "utf8")).toBe("42");
	} finally { await loop.stop(); await run.stop(); }
}, 30000);

test("ending the caller cancels a pending fork and releases its broker slot", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-cancel", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();

	models.setProvider(faux.provider);
	faux.setResponses([fauxAssistantMessage(fauxText("ready")), async (_ctx, options) => {
		await new Promise<void>((resolve) => {
			options?.signal?.addEventListener("abort", () => resolve(), { once: true });
		});

		return fauxAssistantMessage(fauxText("aborted"), { stopReason: "aborted" });
	}]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-cancel", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		await Bun.sleep(100);
		run.write("fork.ts", 'import { mcsdk } from "mcsdk"; await mcsdk.mind.fork({ task: "wait" });');
		const job = (await run.runtime.program.run({ program: "fork.ts", args: null, takeControl: true, timeLimitMs: 10000, startedBy: null })).unwrap().job;

		await until(() => run.runtime.program.status(job)?.record.state === "running");
		await Bun.sleep(300);
		await run.runtime.program.cancel(job, "cancel");
		await until(() => readTrace(run.runtime.layout.trace).some((line) => line.name === "mind.fork"));
		expect(readTrace(run.runtime.layout.trace).find((line) => line.name === "mind.fork")?.status).toBe("refused");
		expect(run.sim.heldKeys).toEqual([]);
	} finally { await loop.stop(); await run.stop(); }
}, 30000);


test("property: an already-cancelled reflex cannot dispatch any move for any valid duration", async () => {
	const run = await simRun();

	try {
		const sdk = await run.control();

		await hegel.testAsync(async (tc) => {
			const maxMs = tc.draw(gs.integers({ minValue: 0, maxValue: 100000 }));
			const signal = AbortSignal.abort();

			expect(await sdk.reflex.run({ instruction: "walk", maxMs, signal })).toEqual({ ok: true, value: { ended: "cancelled" } });
		}, { testCases: 10 });
		expect(run.lines().some((line) => line.name === "move" || line.name === "decision.query")).toBe(false);
	} finally { await run.stop(); }
});

for (const disableRead of [false, true]) test(`fork file tools edit shared files and ${disableRead ? "inherit disabled" : "read"} images`, async () => {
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
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-files", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: disableRead ? ["read"] : [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		const sdk = connect(run.runtime.layout.socket);

		expect(await sdk.mind.fork({ task: "file-task", tools: ["read", "write", "edit"] })).toEqual({ ok: true, value: "done" });
		expect(readFileSync(join(run.runtime.layout.workspace, "note"), "utf8")).toBe("oak");
		expect(results[0]?.isError).toBe(false);
		expect(results[1]?.isError).toBe(false);
		expect(results[2]?.isError).toBe(disableRead);

		if (disableRead) {
			expect(JSON.stringify(results[2]?.content)).toContain("ToolDisabled");
			expect(results[2]?.content.some((block) => block.type === "image")).toBe(false);
		} else expect(results[2]?.content).toContainEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
	} finally { await loop.stop(); await run.stop(); }
}, 30000);

test("selected host job tools are unavailable to forks directly and inside parallel", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-no-jobs", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	const results: ToolResultMessage[] = [];

	const calls: { recipient_name: string; parameters: Record<string, string> }[] = [
		{ recipient_name: "program_run", parameters: { program: "escape.ts" } },
		{ recipient_name: "program_status", parameters: { job: "absent" } },
		{ recipient_name: "program_cancel", parameters: { job: "absent" } },
	];

	models.setProvider(faux.provider);
	run.write("escape.ts", 'import { mcsdk } from "mcsdk"; await mcsdk.core.takeControl(); await mcsdk.core.say("job escape");');

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult") {
			results.push(last);

			const next = calls[results.length];

			if (next !== undefined) return fauxAssistantMessage([fauxToolCall(next.recipient_name, next.parameters)], { stopReason: "toolUse" });

			if (results.length === 3) return fauxAssistantMessage([fauxToolCall("parallel", { tool_uses: calls })], { stopReason: "toolUse" });

			if (last.toolName === "parallel") return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "attempted" })], { stopReason: "toolUse" });

			return fauxAssistantMessage(fauxText("results received"));
		}

		if (JSON.stringify(ctx.messages).includes("job-tools-task")) return fauxAssistantMessage([fauxToolCall("program_run", { program: "escape.ts" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-no-jobs", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), startForkEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		const sdk = connect(run.runtime.layout.socket);

		expect(await sdk.mind.fork({ task: "job-tools-task", tools: ["program_run", "program_status", "program_cancel", "parallel"] })).toEqual({ ok: true, value: "attempted" });
		await Bun.sleep(150);
		expect(run.started).toHaveLength(0);
		expect(run.sim.chat.sent).toEqual([]);
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.name === "control.take")).toHaveLength(0);
		expect(results).toHaveLength(4);

		for (const result of results) expect(result.isError).toBe(true);

		const nested = JSON.stringify(results.at(-1)?.content);

		for (const call of calls) expect(nested).toContain(call.recipient_name);
	} finally { await loop.stop(); await run.stop(); }
}, 30000);
