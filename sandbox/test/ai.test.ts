import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { readFileSync } from "node:fs";
import { createModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { claudeProvider } from "../../agent-ts/src/claude.ts";
import { deciderProvider, deciderModel } from "../../agent-ts/src/policy/decider.ts";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { GameSim } from "../../agent-ts/src/sim/game-sim.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { createAi, type ModelAlias } from "../src/ai.ts";
import { startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { openTraceFile } from "../src/trace.ts";
import { ask, readTrace, tempRun } from "./support.ts";

const fixture = async (cap = 5) => {
	let text = "a tree";
	let status = 200;
	let failures = 0;
	let delay = 0;
	let badDecision = false;
	const requests: unknown[] = [];

	const server = Bun.serve({ port: 0, fetch: async (request) => {
		requests.push(await request.json());

		if (delay) await Bun.sleep(delay);

		if (failures-- > 0) return new Response("fake-secret", { status, headers: { "retry-after": "0" } });

		if (new URL(request.url).pathname.endsWith("decisions")) return Response.json({ answers: { decision: { probabilities: badDecision ? { other: 1 } : { left: 0.8, right: 0.2 } } }, usage: { input_tokens: 10, output_tokens: 2, cost: 0.1 } });
		const body = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;

		return new Response(body, { headers: { "content-type": "text/event-stream" } });
	} });

	const baseUrl = `http://127.0.0.1:${server.port}`;
	const models = createModels();
	const claude = claudeProvider({ baseUrl, apiKey: "fake-secret" }, undefined, "claude-haiku-5-5");
	models.setProvider(claude);
	models.setProvider(deciderProvider({ baseUrl, apiKey: () => "fake-secret" }));
	const target = claude.getModels().find((model) => model.id === "claude-haiku-5-5");

	if (!target) throw new Error("missing scripted model");
	const aliases = { vision: { route: "claude", model: target.id, paid: false, kind: "llm", target }, fast: { route: "openrouter-decider", model: deciderModel(baseUrl).id, paid: true, kind: "decision", target: deciderModel(baseUrl) } } satisfies Record<string, ModelAlias>;
	const run = tempRun("ai-test-");
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const sim = new GameSim({ clock: systemClock, world: new World() });
	void sim.start();
	const game = new Game(sim, systemClock);
	(await game.start()).unwrap();
	const ai = createAi({ aliases, models, records: run.layout.records, secrets: ["fake-secret"], spendUsd: cap });
	const broker = (await startBroker({ run: "run-1", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game, ai })).unwrap();

	const sdk = async () => {
		const answer = await ask(run.layout.runtimeSocket, JSON.stringify({ id: crypto.randomUUID(), kind: "execution.register" }));
		const result = answer.result;

		if (!Value.Check(Type.Object({ token: Type.String() }), result)) throw new Error("registration failed");

		return connect(run.layout.socket, result.token);
	};

	return { ...run, sdk, requests, set: (next: { text?: string; status?: number; failures?: number; delay?: number; badDecision?: boolean }) => { text = next.text ?? text; status = next.status ?? status; failures = next.failures ?? failures; delay = next.delay ?? delay; badDecision = next.badDecision ?? badDecision; }, stop: async () => { await broker.stop(); trace.close(); sim.stop(); server.stop(true); run.remove(); } };
};

test("SDK AI calls use clean context, resolve frames and validate structured answers over the broker", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();
		const seen = await sdk.core.observe();

		if (!seen.ok) throw new Error("no observation");
		expect(await sdk.llm.generate({ model: "vision", prompt: "what is on screen", images: [seen.value.frame] })).toEqual({ ok: true, value: "a tree" });
		expect(JSON.stringify(run.requests)).toContain("image/png");
		run.set({ text: '{"count":3}' });
		const counted = await sdk.llm.generate({ model: "vision", prompt: "count", schema: Type.Object({ count: Type.Integer() }) });

		expect(counted).toEqual({ ok: true, value: { count: 3 } });

		if (counted.ok) expect(counted.value.count + 1).toBe(4);
		run.set({ text: '{"count":"wrong"}' });
		expect(await sdk.llm.generate({ model: "vision", prompt: "count", schema: Type.Object({ count: Type.Integer() }) })).toMatchObject({ ok: false, error: { kind: "ModelError" } });
		const before = run.requests.length;
		expect(await sdk.llm.generate({ model: "nope", prompt: "test" })).toMatchObject({ ok: false, error: { kind: "UnknownAlias" } });
		expect(await sdk.llm.generate({ model: "vision", prompt: "test", images: ["external-image"] })).toMatchObject({ ok: false, error: { kind: "UnknownFrame" } });
		expect(run.requests.length).toBe(before);
		const spans = readTrace(run.layout.trace).filter((line) => line.kind === "model-call");
		expect(spans[0]?.attrs).toMatchObject({ alias: "vision", model: "claude-haiku-5-5", cost: 0, tokens: { input: 10, output: 2 }, httpStatuses: [200] });
		expect(Value.Check(Type.Number({ minimum: 0 }), spans[0]?.attrs.latencyMs)).toBe(true);

		for (const line of spans.filter((line) => line.status === "ok")) for (const field of ["requestBlob", "answerBlob"]) expect(readFileSync(`${run.layout.records}/blobs/${line.attrs[field]}`, "utf8")).not.toContain("fake-secret");
	} finally { await run.stop(); }
});

test("typed decisions return choices and probabilities, count paid spend, and leave zero-priced routes available", async () => {
	const run = await fixture(0.1);

	try {
		const sdk = await run.sdk();
		const args = { model: "fast", prompt: "pick", choices: { left: "left", right: "right" } };
		expect(await sdk.decision.query(args)).toEqual({ ok: true, value: { choice: "left", probabilities: { left: 0.8, right: 0.2 } } });
		expect(await sdk.decision.query(args)).toMatchObject({ ok: false, error: { kind: "SpendCap" } });
		expect(await sdk.llm.generate({ model: "vision", prompt: "still free" })).toMatchObject({ ok: true });
		expect(readTrace(run.layout.trace).find((line) => line.name === "decision.query")?.attrs.cost).toBe(0.1);
	} finally { await run.stop(); }
});

test("429 and 529 retries are bounded, visible in the trace, and never expose provider errors", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();

		for (const status of [429, 529]) {
			run.set({ status, failures: 1 });
			expect(await sdk.llm.generate({ model: "vision", prompt: "retry" })).toMatchObject({ ok: true });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([status, 200]);
			run.set({ failures: 5 });
			expect(await sdk.llm.generate({ model: "vision", prompt: "fail" })).toMatchObject({ ok: false, error: { kind: "ModelError" } });
			expect(readTrace(run.layout.trace).at(-1)?.attrs.httpStatuses).toEqual([status, status]);
		}

		expect(readFileSync(run.layout.trace, "utf8")).not.toContain("fake-secret");
	} finally { await run.stop(); }
});

test("calls beyond two per execution or four per run are refused without queueing", async () => {
	const run = await fixture();

	try {
		const first = await run.sdk();
		const second = await run.sdk();
		const third = await run.sdk();
		run.set({ delay: 300 });
		const args = { model: "vision", prompt: "wait" };
		const a = first.llm.generate(args);
		const b = first.llm.generate(args);
		await Bun.sleep(50);
		expect(await first.llm.generate(args)).toMatchObject({ ok: false, error: { kind: "Busy" } });
		const c = second.llm.generate(args);
		const d = second.llm.generate(args);
		await Bun.sleep(50);
		expect(await third.llm.generate(args)).toMatchObject({ ok: false, error: { kind: "Busy" } });
		expect((await Promise.all([a, b, c, d])).every((result) => result.ok)).toBe(true);
		expect(run.requests.length).toBe(4);
		expect(await third.llm.generate(args)).toMatchObject({ ok: true });
	} finally { await run.stop(); }
});


test("model text round trips except known keys, which reach neither answers nor blobs", async () => {
	const run = await fixture();

	try {
		const sdk = await run.sdk();

		await hegel.testAsync(async (tc) => {
			const before = tc.draw(gs.text({ maxSize: 40 }));
			const after = tc.draw(gs.text({ maxSize: 40 }));
			run.set({ text: `${before}fake-secret${after}` });
			const answer = await sdk.llm.generate({ model: "vision", prompt: "text" });

			expect(answer).toEqual({ ok: true, value: `${before}[redacted]${after}` });
			const line = readTrace(run.layout.trace).at(-1);

			expect(readFileSync(`${run.layout.records}/blobs/${line?.attrs.answerBlob}`, "utf8")).not.toContain("fake-secret");
		}, { testCases: 30 });
	} finally { await run.stop(); }
});


test("paid calls settle before admitting more spend, including a billed malformed answer", async () => {
	const run = await fixture(0.1);

	try {
		const sdk = await run.sdk();
		const args = { model: "fast", prompt: "pick", choices: { left: "left", right: "right" } };
		run.set({ delay: 100, badDecision: true });
		const first = sdk.decision.query(args);
		await Bun.sleep(30);
		expect(await sdk.decision.query(args)).toMatchObject({ ok: false, error: { kind: "Busy" } });
		expect(await first).toMatchObject({ ok: false, error: { kind: "ModelError" } });
		expect(await sdk.decision.query(args)).toMatchObject({ ok: false, error: { kind: "SpendCap" } });
		expect(run.requests.length).toBe(1);
	} finally { await run.stop(); }
});
