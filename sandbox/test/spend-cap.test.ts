import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { systemClock } from "../src/bridge/clock.ts";
import { runAgent } from "../src/agent.ts";
import { imageRef } from "../src/launcher.ts";
import { RUN_OVER, subagentTask } from "../src/main-loop/prompts.ts";
import { createRunSpend, meteredBy, SPEND_CAP_MESSAGE } from "../src/spend.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostEnv, hostUnshare, readTrace, SIM_SET } from "./support.ts";

test("property: calls that never cost more than they reserved never spend more than the cap, however they settle, and a refusal marks the cap reached", () => {
	hegel.test((tc) => {
		const cap = tc.draw(gs.floats({ minValue: 0.01, maxValue: 100 }));
		const spend = createRunSpend(cap);
		const calls = tc.draw(gs.arrays(gs.floats({ minValue: 0, maxValue: 30 }), { maxSize: 40 }));
		const live: (() => void)[] = [];

		for (const reserve of calls) {
			const settle = spend.begin(reserve);

			if (settle === null) {
				expect(spend.isCapped()).toBe(true);
				continue;
			}

			const share = tc.draw(gs.floats({ minValue: 0, maxValue: 1 }));

			live.push(() => settle(reserve * share));

			if (tc.draw(gs.booleans())) live.splice(tc.draw(gs.integers({ minValue: 0, maxValue: live.length - 1 })), 1)[0]?.();
		}

		for (const settle of live) settle();
		expect(spend.spentUsd()).toBeLessThanOrEqual(cap + 1e-9);
	});
});

test("a model priced at 0 is called whatever the spend, and a paid one is refused once the cap is reached", async () => {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

	const faux = fauxProvider({
		provider: "priced",
		models: [
			{ id: "unpaid", cost: zero },
			{ id: "paid", cost: { ...zero, output: 1 } },
		],
	});

	faux.setResponses([fauxAssistantMessage(fauxText("ok"))]);
	const spend = createRunSpend(0);
	const models = createModels();
	models.setProvider(meteredBy(faux.provider, spend));
	const context = { messages: [{ role: "user" as const, content: "Hi.", timestamp: 1 }] };
	const [unpaid, paid] = faux.provider.getModels();

	if (unpaid === undefined || paid === undefined) throw new Error("the faux models are missing");
	expect((await models.completeSimple(unpaid, context)).stopReason).toBe("stop");
	expect(await models.completeSimple(paid, context)).toMatchObject({ stopReason: "error", errorMessage: SPEND_CAP_MESSAGE });
});

/**
 * Haiku's list price: $0.10 per million input tokens, $0.50 per million output tokens. One reply that costs `inputTokens` / 10 µUSD in input and calls `tool`,
 * a bash command unless given, or a summary when it is asked for one.
 */
const reply = (text: string, inputTokens: number, toolCall: boolean, tool: { name: string; input: object } = { name: "bash", input: { command: "true", async: false } }): Response => {
	const start = toolCall ? { type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`, name: tool.name, input: {} } : { type: "text", text: "" };
	const delta = toolCall ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text };

	return new Response(
		[
			{
				type: "message_start",
				message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: start },
			{ type: "content_block_delta", index: 0, delta },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: toolCall ? "tool_use" : "end_turn" }, usage: { output_tokens: 2 } },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

const playCapped = async (capUsd: number, answer: (body: string) => Response, compaction?: Parameters<typeof runAgent>[0]["compaction"]) => {
	const bodies: string[] = [];

	const service = Bun.serve({
		port: 0,
		idleTimeout: 30,
		fetch: async (request) => {
			const body = await request.text();

			bodies.push(body);

			return answer(body);
		},
	});

	const root = realpathSync(mkdtempSync(join(tmpdir(), "spend-cap-test-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });

	void sim.start();

	try {
		const { outcome, layout, failures } = (
			await runAgent({
				runsRoot: root,
				run: "run-1",
				image: imageRef("unused.test/image:1").unwrap(),
				port: sim,
				clock: systemClock,
				aiConfig: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } },
				env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${service.port}`, ANTHROPIC_API_KEY: "test-key" },
				unshare: hostUnshare,
				objective: "keep working",
				model: "main",
				seconds: 120,
				set: SIM_SET,
				disabled: [],
				spendCapUsd: capUsd,
				compaction,
				startEnv: (layout) => hostEnv(layout.workspace),
				startForkEnv: (layout) => hostEnv(layout.workspace),
			})
		).unwrap();

		const calls = readTrace(layout.trace).filter((line) => line.kind === "turn" || line.kind === "compaction");
		const spent = calls.reduce((sum, line) => sum + Number(line.attrs.cost), 0);

		return { outcome, failures, bodies, calls, spent, manifest: JSON.parse(await Bun.file(join(layout.records, "manifest.json")).text()) };
	} finally {
		sim.stop();
		await service.stop(true);
		rmSync(root, { recursive: true, force: true });
	}
};

test("a run whose main turns alone reach the spend cap ends as spend-capped with a finished manifest, sends no model call that did not fit, and spends no more than the cap", async () => {
	const cap = 0.35;
	const ran = await playCapped(cap, () => reply("", 1_000_000, true));

	expect(ran.outcome.ended).toBe("spend-capped");
	expect(ran.failures).toEqual([]);
	expect(ran.manifest).toMatchObject({ status: "finished", outcome: { ended: "spend-capped" }, limits: { spendCapUsd: cap } });
	expect(ran.spent).toBeLessThanOrEqual(cap);
	expect(ran.spent).toBeGreaterThan(0.2);
	expect(ran.bodies).toHaveLength(ran.calls.filter((line) => line.status === "ok").length);
	expect(ran.bodies.filter((body) => body.includes(RUN_OVER))).toHaveLength(0);
}, 120_000);

test("a compaction's summary counts against the spend cap", async () => {
	const cap = 0.5;

	const ran = await playCapped(cap, (body) => (body.includes("<conversation>") ? reply("## Objective\nkeep working", 2_000_000, false) : reply("", 1_000, true)), {
		background_start_tokens: 100,
		keep_recent_tokens: 10,
		reserve_tokens: 1_000,
		prompt: "game",
	});

	expect(ran.outcome.ended).toBe("spend-capped");
	expect(ran.calls.filter((line) => line.kind === "compaction").length).toBeGreaterThan(0);
	expect(ran.spent).toBeLessThanOrEqual(cap);
	expect(ran.spent).toBeGreaterThan(cap - 0.3);
}, 120_000);

test("a task child's turns count against the spend cap", async () => {
	const cap = 0.35;
	const task = { name: "task", input: { description: "spend", prompt: "keep running true" } };
	const ran = await playCapped(cap, (body) => (body.includes(subagentTask("keep running true")) ? reply("", 1_000_000, true) : reply("", 1_000, true, task)));
	const childTurns = ran.calls.filter((line) => line.kind === "turn" && line.name === "task");

	expect(ran.outcome.ended).toBe("spend-capped");
	expect(childTurns.reduce((sum, line) => sum + Number(line.attrs.cost), 0)).toBeGreaterThan(0.2);
	expect(ran.spent).toBeLessThanOrEqual(cap);
}, 120_000);
