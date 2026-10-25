import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { connect } from "../../mcsdk/src/client.ts";
import { reflexMember } from "../../mcsdk/src/reflex.ts";
import { openMainLoop } from "../src/main-loop.ts";
import type { ToolName } from "../src/tool-names.ts";
import { hostEnv, simRun, simRuntime, readTrace } from "./support.ts";

const until = async (predicate: () => boolean) => {
	const deadline = performance.now() + 10000;

	while (!predicate() && performance.now() < deadline) await Bun.sleep(10);
	expect(predicate()).toBe(true);
};

test("reflex follows typed choices on the caller's SDK, holds through a slow decision, hands back and leaves control with the caller", async () => {
	const run = await simRun();

	try {
		const registration = await run.control();
		const sdk = connect(run.layout.socket, registration.token);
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
		const registration = await run.control();
		const sdk = connect(run.layout.socket, registration.token);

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
		const registration = await run.register();
		const sdk = connect(run.layout.socket, registration.token);
		const result = await sdk.mind.fork({ task: "inspect", tools: ["unknown_tool"] });

		expect(result).toMatchObject({ ok: false, error: { kind: "BadArgument" } });
	} finally { await run.stop(); }
});

test("reflex expiry and cancellation do not dispatch a late model answer", async () => {
	const run = await simRun();

	try {
		const registration = await run.control();
		const sdk = connect(run.layout.socket, registration.token);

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

		if (text.includes("fork-task")) return fauxAssistantMessage([fauxToolCall("repl_eval", { code: 'await Bun.write("planted", "bad")', takeControl: true }), fauxToolCall("program_run", { program: "bad.ts" }), fauxToolCall("say", { text: "bad" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("walnut remembered"));
	};

	faux.setResponses([respond]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-test", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), disabled: ["papercut"] });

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
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.name === "control.grant").length).toBe(1);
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
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-parallel", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		await Bun.sleep(100);
		const reply = await run.runtime.repl.eval({ code: 'const { mcsdk } = await import("mcsdk"); await mcsdk.mind.fork({ task: "parallel-fork-task" })', timeoutMs: 10000, takeControl: false, supersede: false, startedBy: null });

		expect(reply.unwrap().result).toEqual({ ok: true, value: "direct answer" });
		expect(nestedResult?.isError).toBe(true);
		expect(JSON.stringify(nestedResult?.content)).toContain("tool_unavailable");
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.kind === "tool-call" && line.name === "fork_answer")).toHaveLength(1);
	} finally {
		await loop.stop();
		await run.stop();
	}
}, 30000);

test("a fork's requested REPL computes and observes without control, even while the caller's REPL awaits its answer", async () => {
	const run = await simRuntime();
	const faux = fauxProvider({ provider: "fork-observe", models: [{ id: "faux", input: ["text"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	let result = "";

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult") {
			result = JSON.stringify(last);

			return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "observed" })], { stopReason: "toolUse" });
		}

		if (JSON.stringify(ctx.messages).includes("observe-task")) return fauxAssistantMessage([fauxToolCall("repl_eval", { code: 'const { mcsdk } = await import("mcsdk"); const image = await mcsdk.core.observe(); const held = await mcsdk.core.control.status(); const moved = await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1 }); ({ image: image.ok, held, moved, value: 6 * 7 })' })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-observe", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		await Bun.sleep(100);
		const reply = await run.runtime.repl.eval({ code: 'const { mcsdk } = await import("mcsdk"); await mcsdk.mind.fork({ task: "observe-task", tools: ["repl_eval", "program_status"] })', timeoutMs: 10000, takeControl: true, supersede: false, startedBy: null });
		expect(reply.unwrap().result).toEqual({ ok: true, value: "observed" });
		expect(result).toContain("NoControl");
		expect(result).toContain('42');
		expect(result).toContain('image');
		expect(readTrace(run.runtime.layout.trace).filter((line) => line.name === "control.grant").length).toBe(1);
		expect(run.sim.heldKeys).toEqual([]);
	} finally { await loop.stop(); await run.stop(); }
}, 30000);


const forkViewsImage = async (disabled: ToolName[]) => {
	const run = await simRuntime();
	const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a crop")]);
	const faux = fauxProvider({ provider: "fork-image", models: [{ id: "faux", input: ["text", "image"] }] });
	const models = createModels();
	let viewed: ToolResultMessage | undefined;

	models.setProvider(faux.provider);

	const respond: Parameters<typeof faux.setResponses>[0][number] = (ctx) => {
		faux.appendResponses([respond]);
		const last = ctx.messages.at(-1);

		if (last?.role === "toolResult") {
			viewed = last;

			return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "seen" })], { stopReason: "toolUse" });
		}

		if (JSON.stringify(ctx.messages).includes("image-task")) return fauxAssistantMessage([fauxToolCall("view_image", { path: "crop.png" })], { stopReason: "toolUse" });

		return fauxAssistantMessage(fauxText("ready"));
	};

	faux.setResponses([respond]);
	writeFileSync(join(run.runtime.layout.workspace, "crop.png"), png);
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-image", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), disabled });

	try {
		await loop.deliver({ kind: "user", text: "hello" });
		await Bun.sleep(100);
		const reply = await run.runtime.repl.eval({ code: 'const { mcsdk } = await import("mcsdk"); await mcsdk.mind.fork({ task: "image-task" })', timeoutMs: 10000, takeControl: false, supersede: false, startedBy: null });
		const call = readTrace(run.runtime.layout.trace).find((line) => line.kind === "tool-call" && line.name === "view_image");

		return { png, answer: reply.unwrap().result, viewed, call, blobs: readdirSync(run.runtime.layout.blobs).map((hash) => readFileSync(join(run.runtime.layout.blobs, hash), "utf8")) };
	} finally { await loop.stop(); await run.stop(); }
};

test("a fork's view_image puts the workspace image into the fork's next model request", async () => {
	const { png, answer, viewed, call } = await forkViewsImage([]);

	expect(answer).toEqual({ ok: true, value: "seen" });
	expect(viewed?.isError).toBe(false);
	expect(viewed?.content.filter((block) => block.type === "image")).toEqual([{ type: "image", mimeType: "image/png", data: png.toString("base64") }]);
	expect(call?.status).toBe("ok");
}, 30000);

test("a fork of a main conversation that disables view_image gets ToolDisabled, and the image is neither read nor kept", async () => {
	const { png, answer, viewed, call, blobs } = await forkViewsImage(["view_image"]);

	expect(answer).toEqual({ ok: true, value: "seen" });
	expect(viewed?.isError).toBe(true);
	expect(JSON.stringify(viewed?.content)).toContain("ToolDisabled");
	expect(viewed?.content.some((block) => block.type === "image")).toBe(false);
	expect(call?.status).toBe("refused");
	expect(blobs).not.toContain(png.toString("base64"));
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
	const loop = await openMainLoop({ runtime: run.runtime, storage: new MemoryStorage(), models, model: { provider: "fork-cancel", modelId: "faux" }, alias: "main", instructions: "Play.", startEnv: () => hostEnv(run.runtime.layout.workspace), disabled: [] });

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
		const registration = await run.control();
		const sdk = connect(run.layout.socket, registration.token);

		await hegel.testAsync(async (tc) => {
			const maxMs = tc.draw(gs.integers({ minValue: 0, maxValue: 100000 }));
			const signal = AbortSignal.abort();

			expect(await sdk.reflex.run({ instruction: "walk", maxMs, signal })).toEqual({ ok: true, value: { ended: "cancelled" } });
		}, { testCases: 10 });
		expect(run.lines().some((line) => line.name === "move" || line.name === "decision.query")).toBe(false);
	} finally { await run.stop(); }
});
