import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import { type AgentOutcome, runAgent } from "../src/agent.ts";
import { imageRef } from "../src/launcher.ts";
import { RUN_OVER } from "../src/main-loop/prompts.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostEnv, hostUnshare, readTrace, SIM_SET } from "./support.ts";

/** One Anthropic messages stream that answers "ok" and ends the turn. */
const ok = (): Response =>
	new Response(
		[
			{
				type: "message_start",
				message: { id: "msg_test", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);

test("property: a run that reaches its time cap or that its caller finishes sends the end of the run to the model once, in one post-run phase; a stopped run sends nothing more", async () => {
	await hegel.testAsync(
		async (tc) => {
			const end = tc.draw(gs.sampledFrom<AgentOutcome["ended"]>(["time", "finished", "stopped"]));
			const bodies: string[] = [];

			const service = Bun.serve({
				port: 0,
				fetch: async (request) => {
					bodies.push(await request.text());

					return ok();
				},
			});

			const root = realpathSync(mkdtempSync(join(tmpdir(), "post-run-test-")));
			const sim = new GameSim({ clock: systemClock, world: new World() });

			void sim.start();

			try {
				const ran = await runAgent(
					{
						runsRoot: root,
						run: "run-1",
						image: imageRef("unused.test/image:1").unwrap(),
						port: sim,
						clock: systemClock,
						aiConfig: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } },
						env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${service.port}`, ANTHROPIC_API_KEY: "test-key" },
						unshare: hostUnshare,
						objective: "wait",
						model: "main",
						seconds: end === "time" ? 1 : 60,
						set: SIM_SET,
						disabled: [],
						spendCapUsd: 10,
						startEnv: (layout) => hostEnv(layout.workspace),
					},
					({ finish, stop }) => {
						if (end === "finished") setTimeout(finish, 500);
						else if (end === "stopped") setTimeout(stop, 500);
					},
				);

				const { outcome, layout, failures } = ran.unwrap();

				expect(outcome).toMatchObject({ ended: end });
				expect(failures).toEqual([]);
				expect(bodies.filter((body) => body.includes(RUN_OVER))).toHaveLength(end === "stopped" ? 0 : 1);
				expect(
					readTrace(layout.trace)
						.filter((line) => line.kind === "phase")
						.map((line) => [line.name, line.attrs.ended]),
				).toEqual(end === "stopped" ? [] : [["post-run", "turn-ended"]]);
			} finally {
				sim.stop();
				await service.stop(true);
				rmSync(root, { recursive: true, force: true });
			}
		},
		{ testCases: 6 },
	);
}, 120_000);
