import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { claudeProvider } from "../src/models/claude.ts";
import { deciderProvider, deciderModel } from "../src/models/decider.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { RATE_LIMIT_POLICY, type RateLimitPolicy } from "../src/models/rate-limit.ts";
import { createAi, type ModelAlias } from "../src/ai.ts";
import type { JsonSchema } from "../src/models/structured-output.ts";
import { createImages } from "../src/images.ts";
import { MAX_IMAGE_BYTES, readWorkspaceImage } from "../src/workspace-image.ts";
import { runRateLimits } from "../src/rate-limits.ts";
import { startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { openTraceFile } from "../src/trace.ts";
import { LOADED_WAIT_MS, waitUntil } from "./broker-support.ts";
import { rawExecution, readTrace, tempRun } from "./support.ts";

const fixture = async (policy: RateLimitPolicy = RATE_LIMIT_POLICY, attemptMs?: number) => {
	let text = "a tree";
	let status = 200;
	let retryAfter = "0";
	let failures = 0;
	let delay = 0;
	let badDecision = false;
	let stallBody = false;
	const requests: unknown[] = [];

	const server = Bun.serve({
		port: 0,
		fetch: async (request) => {
			requests.push(await request.json());

			if (delay) await Bun.sleep(delay);

			if (stallBody)
				return new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("{"));
						},
					}),
				);

			if (failures-- > 0) return new Response("fake-secret", { status, headers: { "retry-after": retryAfter } });

			if (new URL(request.url).pathname.endsWith("responses")) {
				const message = { type: "message", id: "msg_test", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };

				const events = [
					{ type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
					{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_test", delta: text },
					{ type: "response.output_item.done", output_index: 0, item: message },
					{
						type: "response.completed",
						response: { id: "resp_test", status: "completed", output: [message], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12, input_tokens_details: { cached_tokens: 0 } } },
					},
				];

				return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
			}

			if (new URL(request.url).pathname.endsWith("decisions"))
				return Response.json({ answers: { decision: { probabilities: badDecision ? { other: 1 } : { left: 0.8, right: 0.2 } } }, usage: { input_tokens: 10, output_tokens: 2, cost: 0.1 } });
			const body = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;

			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		},
	});

	const baseUrl = `http://127.0.0.1:${server.port}`;
	const models = createModels();
	const claude = claudeProvider({ baseUrl, apiKey: "fake-secret" });
	models.setProvider(claude);
	models.setProvider(deciderProvider({ endpoint: () => ({ baseUrl, apiKey: "fake-secret" }) }));
	const target = claude.getModels().find((model) => model.id === "claude-haiku-5-5");

	if (!target) throw new Error("missing scripted model");

	const codex: Model<"openai-responses"> = {
		id: "gpt-6-luna",
		name: "gpt-6-luna",
		provider: "openai",
		api: "openai-responses",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 32768,
	};

	models.setProvider(
		createProvider({ id: "openai", models: [codex], auth: { apiKey: { name: "OPENAI_API_KEY", resolve: async () => ({ auth: { apiKey: "fake-secret" } }) } }, api: openAIResponsesApi() }),
	);

	const aliases = {
		vision: { route: "anthropic", model: target.id, priced: true, kind: "llm", target },
		codex: { route: "openai", model: codex.id, priced: false, kind: "llm", target: codex },
		fast: { route: "typesafeai", model: deciderModel().id, priced: true, kind: "decision", target: deciderModel() },
	} satisfies Record<string, ModelAlias>;

	const run = tempRun("ai-test-");
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const sim = new GameSim({ clock: systemClock, world: new World() });
	void sim.start();
	const game = new Game(sim, systemClock);
	(await game.start()).unwrap();
	const { fetchAs } = runRateLimits(run.layout.rateLimits, { pause: async () => true, resume: async () => undefined, giveUp: () => undefined }, policy);
	const images = createImages(async (path) => readWorkspaceImage(run.layout.workspace, path));
	const ai = createAi({ aliases, models, images, records: run.layout.records, fetchAs, secrets: ["fake-secret"], attemptMs });
	const broker = (await startBroker({ run: "run-1", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, ai, images, papercut: () => undefined })).unwrap();

	const sdk = () => connect(run.layout.socket);

	return {
		...run,
		sdk,
		ai,
		broker,
		requests,
		set: (next: { text?: string; status?: number; retryAfter?: string; failures?: number; delay?: number; badDecision?: boolean; stallBody?: boolean }) => {
			text = next.text ?? text;
			status = next.status ?? status;
			retryAfter = next.retryAfter ?? retryAfter;
			failures = next.failures ?? failures;
			delay = next.delay ?? delay;
			badDecision = next.badDecision ?? badDecision;
			stallBody = next.stallBody ?? stallBody;
		},
		stop: async () => {
			await broker.stop();
			trace.close();
			sim.stop();
			server.stop(true);
			run.remove();
		},
	};
};

test("SDK AI calls use clean context, resolve frames and validate structured answers over the broker", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();
		const seen = await sdk.core.observe();

		if (seen.isErr()) throw new Error("no observation");
		expect(await sdk.ai.generate({ model: "vision", prompt: "what is on screen", images: [seen.value.frame] })).toEqual(Result.ok("a tree"));
		expect(JSON.stringify(run.requests)).toContain("image/png");
		run.set({ text: '{"count":3}' });
		const schema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false };
		const counted = await sdk.ai.generate({ model: "vision", prompt: "count", schema });

		expect(counted).toEqual(Result.ok({ count: 3 }));
		run.set({ text: '{"count":"wrong"}' });
		expect(await sdk.ai.generate({ model: "vision", prompt: "count", schema })).toMatchObject({ status: "error", error: { kind: "ModelError" } });
		const before = run.requests.length;
		expect(await sdk.ai.generate({ model: "nope", prompt: "test" })).toMatchObject({ status: "error", error: { kind: "UnknownAlias" } });
		expect(await sdk.ai.generate({ model: "vision", prompt: "test", images: ["external-image"] })).toMatchObject({
			status: "error",
			error: { kind: "UnknownFrame", message: expect.stringContaining("observe in this run") },
		});
		expect(run.requests.length).toBe(before);
		const spans = readTrace(run.layout.trace).filter((line) => line.kind === "model-call");
		expect(spans[0]?.attrs).toMatchObject({ alias: "vision", model: "claude-haiku-5-5", cost: 0, tokens: { input: 10, output: 2 }, httpStatuses: [200] });
		expect(Value.Check(Type.Number({ minimum: 0 }), spans[0]?.attrs.latencyMs)).toBe(true);

		for (const line of spans.filter((line) => line.status === "ok"))
			for (const field of ["requestBlob", "answerBlob"]) expect(readFileSync(`${run.layout.records}/blobs/${line.attrs[field]}`, "utf8")).not.toContain("fake-secret");
	} finally {
		await run.stop();
	}
});

test("a schema goes to each route as its native structured output, the answer is still checked against all of it, and a schema strict output cannot take is refused before any model call", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();
		const schema = { type: "object", properties: { count: { type: "integer", minimum: 0 }, tags: { type: "array", items: { type: "string" }, uniqueItems: true } }, required: ["count", "tags"] };
		const closed = (count: JsonSchema, tags: JsonSchema) => ({ type: "object", properties: { count, tags }, required: ["count", "tags"], additionalProperties: false });
		run.set({ text: '{"count":3,"tags":["a"]}' });

		for (const model of ["vision", "codex"]) expect(await sdk.ai.generate({ model, prompt: "count", schema })).toEqual(Result.ok({ count: 3, tags: ["a"] }));
		const [claude, codex] = run.requests.slice(-2);

		expect(claude).toHaveProperty(["output_config", "format"], { type: "json_schema", schema: closed({ type: "integer" }, { type: "array", items: { type: "string" } }) });
		expect(codex).toHaveProperty("text", {
			format: { type: "json_schema", name: "answer", strict: true, schema: closed({ type: "integer", minimum: 0 }, { type: "array", items: { type: "string" } }) },
		});
		expect(JSON.stringify(run.requests.slice(-2))).not.toContain("Return only JSON");
		run.set({ text: '{"count":-1,"tags":["a","a"]}' });
		expect(await sdk.ai.generate({ model: "vision", prompt: "count", schema })).toMatchObject({ status: "error", error: { kind: "ModelError" } });
		const before = run.requests.length;

		expect(await sdk.ai.generate({ model: "codex", prompt: "count", schema: { ...schema, required: ["count"] } })).toMatchObject({
			status: "error",
			error: { kind: "BadArgument", message: expect.stringContaining("/schema/properties/tags") },
		});
		expect(await sdk.ai.generate({ model: "vision", prompt: "count", schema: { type: "array", items: { type: "integer" } } })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		expect(await sdk.ai.generate({ model: "codex", prompt: "count", schema: { type: "object", properties: { x: { type: "string", not: { enum: ["bad"] } } }, required: ["x"] } })).toMatchObject({
			status: "error",
			error: { kind: "BadArgument", message: expect.stringContaining("/schema/properties/x/not") },
		});
		const nullable = (inner: JsonSchema): JsonSchema => ({ type: "object", properties: { x: { type: ["object", "null"], properties: { a: { type: "string" } }, ...inner } }, required: ["x"] });

		expect(await sdk.ai.generate({ model: "codex", prompt: "count", schema: nullable({}) })).toMatchObject({
			status: "error",
			error: { kind: "BadArgument", message: expect.stringContaining("/schema/properties/x/properties/a") },
		});
		expect(run.requests.length).toBe(before);
		run.set({ text: '{"x":null}' });
		expect(await sdk.ai.generate({ model: "codex", prompt: "count", schema: nullable({ required: ["a"] }) })).toEqual(Result.ok({ x: null }));
		expect(run.requests.at(-1)).toHaveProperty(["text", "format", "schema", "properties", "x"], {
			type: ["object", "null"],
			properties: { a: { type: "string" } },
			required: ["a"],
			additionalProperties: false,
		});
	} finally {
		await run.stop();
	}
});

test("a call of a model with no price is sent, the trace records its cost as unknown, null, and its execution's spend stays unknown after a priced call", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();
		expect(await sdk.ai.generate({ model: "codex", prompt: "unpriced" })).toMatchObject({ status: "ok" });
		expect(await sdk.ai.generate({ model: "vision", prompt: "priced" })).toMatchObject({ status: "ok" });
		const calls = readTrace(run.layout.trace).filter((line) => line.kind === "model-call");

		expect(calls.find((line) => line.attrs.alias === "codex")?.attrs.cost).toBeNull();
		expect(calls.find((line) => line.attrs.alias === "vision")?.attrs.cost).toEqual(expect.any(Number));
		expect(run.ai.spentOn(calls[0]?.execution ?? "")).toBeNull();
	} finally {
		await run.stop();
	}
});

test("typed decisions return choices and probabilities and record the cost the service reports", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();
		const args = { model: "fast", prompt: "pick", choices: { left: "left", right: "right" } };
		expect(await sdk.ai.decide(args)).toEqual(Result.ok({ choice: "left", probabilities: { left: 0.8, right: 0.2 } }));
		expect(readTrace(run.layout.trace).find((line) => line.name === "ai.decide")?.attrs.cost).toBe(0.1);
	} finally {
		await run.stop();
	}
});

test("429 and 529 are waited out and sent again, every attempt visible in the trace, and a wait past the pause bound returns the refusal", async () => {
	for (const status of [429, 529]) {
		const run = await fixture({ firstWaitMs: 10, maxWaitMs: 40, maxPauseMs: 500 });

		try {
			const sdk = await run.sdk();

			run.set({ status, failures: 3 });
			expect(await sdk.ai.generate({ model: "vision", prompt: "retry" })).toMatchObject({ status: "ok" });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([status, status, status, 200]);
			run.set({ failures: 2, retryAfter: "" });
			expect(await sdk.ai.generate({ model: "vision", prompt: "backoff" })).toMatchObject({ status: "ok" });
			run.set({ failures: 99, retryAfter: "1" });
			expect(await sdk.ai.generate({ model: "vision", prompt: "fail" })).toMatchObject({ status: "error", error: { kind: "ModelError" } });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([status]);
			expect(readFileSync(run.layout.rateLimits, "utf8")).toContain('"kind":"rate-limit-give-up","service":"vision"');
			expect(readFileSync(run.layout.trace, "utf8")).not.toContain("fake-secret");
		} finally {
			await run.stop();
		}
	}
});

test("each attempt of a call has its own time limit, which waits between attempts do not count, for both AI APIs", async () => {
	const run = await fixture(RATE_LIMIT_POLICY, 300);

	try {
		const sdk = await run.sdk();
		const calls = [() => sdk.ai.generate({ model: "vision", prompt: "wait" }), () => sdk.ai.decide({ model: "fast", prompt: "pick", choices: { left: "left", right: "right" } })];

		for (const call of calls) {
			run.set({ status: 429, failures: 1, retryAfter: "1", delay: 0 });
			expect(await call()).toMatchObject({ status: "ok" });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([429, 200]);
			run.set({ delay: 600 });
			expect(await call()).toMatchObject({ status: "error", error: { kind: "ModelError" } });
		}
	} finally {
		await run.stop();
	}
});

test("both broker AI APIs end stalled bodies and free their call slots", async () => {
	const run = await fixture(RATE_LIMIT_POLICY, 100);

	try {
		const sdk = await run.sdk();
		const calls = [() => sdk.ai.generate({ model: "vision", prompt: "wait" }), () => sdk.ai.decide({ model: "fast", prompt: "pick", choices: { left: "left", right: "right" } })];

		for (const call of calls) {
			run.set({ stallBody: true });
			expect(await call()).toMatchObject({ status: "error", error: { kind: "ModelError" } });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([200]);
			run.set({ stallBody: false });
			expect(await call()).toMatchObject({ status: "ok" });
		}
	} finally {
		await run.stop();
	}
}, 3000);

test.each(["its program ends", "the run stops"])("a model call in flight when %s is cancelled, not waited for, and traced before its execution", async (end) => {
	const run = await fixture(RATE_LIMIT_POLICY, 10_000);

	try {
		const program = await rawExecution(run.layout.socket);
		const lines = () => readTrace(run.layout.trace).filter((line) => line.execution === program.execution);

		run.set({ stallBody: true });
		program.socket.write(`${JSON.stringify({ id: "text", kind: "ai.generate", model: "vision", prompt: "wait" })}\n`);
		program.socket.write(`${JSON.stringify({ id: "choice", kind: "ai.decide", model: "fast", prompt: "pick", choices: { left: "left", right: "right" } })}\n`);
		await waitUntil(() => run.requests.length === 2, LOADED_WAIT_MS);

		if (end === "the run stops") await run.broker.stop();
		else program.socket.end();
		await waitUntil(() => lines().some((line) => line.kind === "execution"), LOADED_WAIT_MS);
		const calls = lines().filter((line) => line.kind === "model-call");

		expect(calls.map((line) => [line.name, line.status, line.attrs.code]).toSorted()).toEqual([
			["ai.decide", "refused", "execution-ended"],
			["ai.generate", "refused", "execution-ended"],
		]);
		expect(lines().at(-1)?.kind).toBe("execution");
	} finally {
		await run.stop();
	}
});

test("calls beyond two per execution or four per run are refused without queueing", async () => {
	const run = await fixture();

	try {
		const first = await run.sdk();
		const second = await run.sdk();
		const third = await run.sdk();
		run.set({ delay: 300 });
		const args = { model: "vision", prompt: "wait" };
		const a = first.ai.generate(args);
		const b = first.ai.generate(args);
		await Bun.sleep(50);
		expect(await first.ai.generate(args)).toMatchObject({ status: "error", error: { kind: "Busy" } });
		const c = second.ai.generate(args);
		const d = second.ai.generate(args);
		await Bun.sleep(50);
		expect(await third.ai.generate(args)).toMatchObject({ status: "error", error: { kind: "Busy" } });
		expect((await Promise.all([a, b, c, d])).every((result) => result.isOk())).toBe(true);
		expect(run.requests.length).toBe(4);
		expect(await third.ai.generate(args)).toMatchObject({ status: "ok" });
	} finally {
		await run.stop();
	}
});

test("model text round trips except known keys, which reach neither answers nor blobs", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();

		await hegel.testAsync(
			async (tc) => {
				const before = tc.draw(gs.text({ maxSize: 40 }));
				const after = tc.draw(gs.text({ maxSize: 40 }));
				run.set({ text: `${before}fake-secret${after}` });
				const answer = await sdk.ai.generate({ model: "vision", prompt: "text" });

				expect(answer).toEqual(Result.ok(`${before}[redacted]${after}`));
				const line = readTrace(run.layout.trace).at(-1);

				expect(readFileSync(`${run.layout.records}/blobs/${line?.attrs.answerBlob}`, "utf8")).not.toContain("fake-secret");
			},
			{ testCases: 30 },
		);
	} finally {
		await run.stop();
	}
});

test("AI calls take PNG and JPEG files from the workspace; a path outside it, a symlink, a missing file, a non-file, a non-image and an oversize file are refused before any model call and never read", async () => {
	const run = await fixture();
	const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a crop")]);
	const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a photo")]);
	const secret = Buffer.concat([png, Buffer.from("SECRET-BYTES")]);
	const workspace = run.layout.workspace;
	const at = (path: string) => join(workspace, path);

	try {
		const sdk = await run.sdk();

		writeFileSync(at("crop.png"), png);
		mkdirSync(at("out"));
		writeFileSync(at("out/photo.jpg"), jpeg);
		writeFileSync(join(run.root, "secret.png"), secret);
		symlinkSync(join(run.root, "secret.png"), at("link.png"));
		symlinkSync(run.root, at("up"));
		mkdirSync(at("dir.png"));
		expect(Bun.spawnSync(["mkfifo", at("pipe.png")]).success).toBe(true);
		writeFileSync(at("notes.png"), "not an image");
		writeFileSync(at("big.png"), Buffer.concat([png, Buffer.alloc(MAX_IMAGE_BYTES)]));

		expect(await sdk.ai.generate({ model: "vision", prompt: "describe", images: [{ path: "crop.png" }, { path: "/work/out/photo.jpg" }] })).toEqual(Result.ok("a tree"));
		expect(await sdk.ai.decide({ model: "fast", prompt: "pick", images: [{ path: "./out/../crop.png" }], choices: { left: "left", right: "right" } })).toMatchObject({ status: "ok" });
		const sent = JSON.stringify(run.requests);

		expect(sent).toContain(png.toString("base64"));
		expect(sent).toContain(jpeg.toString("base64"));
		expect(sent).toContain("image/jpeg");
		const generated = readTrace(run.layout.trace).find((line) => line.name === "ai.generate");

		expect(generated?.attrs.imageBlobs).toBeArrayOfSize(2);
		expect([generated?.attrs.imageBlobs].flat().map((hash) => readFileSync(join(run.layout.records, "blobs", String(hash)), "utf8"))).toEqual([png.toString("base64"), jpeg.toString("base64")]);
		const before = run.requests.length;

		for (const [path, reason] of [
			["../secret.png", "outside-workspace"],
			["/etc/passwd", "outside-workspace"],
			["/work/../secret.png", "outside-workspace"],
			["link.png", "symlink"],
			["up/secret.png", "symlink"],
			["nothing.png", "missing"],
			["crop.png/inside.png", "missing"],
			["dir.png", "not-a-file"],
			["pipe.png", "not-a-file"],
			["notes.png", "not-an-image"],
			["big.png", "too-large"],
		] as const) {
			expect({ path, answer: await sdk.ai.generate({ model: "vision", prompt: "describe", images: [{ path: "crop.png" }, { path }] }) }).toMatchObject({
				path,
				answer: { status: "error", error: { kind: "BadImage", reason } },
			});
		}

		expect(run.requests.length).toBe(before);
		const kept = [readFileSync(run.layout.trace, "utf8"), ...readdirSync(join(run.layout.records, "blobs")).map((hash) => readFileSync(join(run.layout.records, "blobs", hash), "utf8"))].join("\n");

		expect(kept).not.toContain(secret.toString("base64"));
		expect(kept).not.toContain("SECRET-BYTES");
	} finally {
		await run.stop();
	}
});
