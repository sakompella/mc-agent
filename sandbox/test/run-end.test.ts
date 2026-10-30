import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../src/bridge/clock.ts";
import { runAgent } from "../src/agent.ts";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { imageRef } from "../src/launcher.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostEnv, hostUnshare, SIM_SET } from "./support.ts";

/** One Anthropic messages stream of `block`, ending the turn or asking for its tool call. */
const reply = (block: { type: "text"; text: string } | { type: "tool_use"; name: string; input: { command: string; async: boolean } }): Response => {
	const start = block.type === "text" ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`, name: block.name, input: {} };
	const delta = block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };

	return new Response(
		[
			{
				type: "message_start",
				message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: start },
			{ type: "content_block_delta", index: 0, delta },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use" }, usage: { output_tokens: 2 } },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

const END_SENTENCE = "The run ends at the time cap or when the objective is met.";

test.each([undefined, "low", "medium", "high"] as const)(
	"a run keeps its alias effort %s, runs to its cap without an idle end, and states the end once",
	async (effort) => {
		const bodies: string[] = [];

		const service = Bun.serve({
			port: 0,
			idleTimeout: 30,
			fetch: async (request) => {
				bodies.push(await request.text());

				return reply({ type: "text", text: "ok" });
			},
		});

		const root = realpathSync(mkdtempSync(join(tmpdir(), "run-end-test-")));
		const sim = new GameSim({ clock: systemClock, world: new World() });

		void sim.start();

		try {
			const start = performance.now();

			const ran = await runAgent({
				runsRoot: root,
				run: "run-1",
				image: imageRef("unused.test/image:1").unwrap(),
				port: sim,
				clock: systemClock,
				aiConfig: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5", effort } } },
				env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${service.port}`, ANTHROPIC_API_KEY: "test-key" },
				unshare: hostUnshare,
				objective: "wait",
				model: "main",
				seconds: 3,
				set: SIM_SET,
				disabled: [],
				spendCapUsd: 10,
				startEnv: (layout) => hostEnv(layout.workspace),
			});

			const { outcome, layout, failures } = ran.unwrap();

			expect(failures).toEqual([]);
			expect(outcome.ended).toBe("time");
			expect((performance.now() - start) / 1000).toBeGreaterThanOrEqual(3);
			expect(outcome.idleS).toBeGreaterThan(2);
			expect(outcome.lastTurnS).not.toBeNull();
			expect(JSON.parse(readFileSync(layout.manifest, "utf8")).outcome).toEqual(outcome);
			expect(bodies[0]?.split(END_SENTENCE)).toHaveLength(2);
			expect(bodies[0]).not.toMatch(/idle|in which no turn/i);
			expect(bodies[0]).toContain("Objective: wait");
			expect(JSON.parse(bodies[0] ?? "{}").output_config.effort).toBe(effort ?? "medium");
			expect(JSON.parse(readFileSync(layout.manifest, "utf8")).models.main.effort).toBe(effort);
			expect(JSON.parse(readFileSync(layout.manifest, "utf8")).imageWindow).toEqual(IMAGE_WINDOW);
		} finally {
			sim.stop();
			await service.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	},
	60_000,
);
