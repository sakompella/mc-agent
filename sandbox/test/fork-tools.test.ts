import { Result } from "better-result";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord";
import { connect } from "../../mcsdk/src/client.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { hostEnv, simRuntime, testerSays } from "./support.ts";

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
