import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../src/bridge/clock.ts";
import { runAgent } from "../src/agent.ts";
import { imageRef } from "../src/launcher.ts";
import { RUN_OVER, RUN_STARTED } from "../src/main-loop.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { hostEnv, hostUnshare, SIM_SET, untimed } from "./support.ts";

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

const IDLE_MS = 500;

/** A request body to the Anthropic messages API, as far as the test reads it. */
const RequestBody = Type.Object({
	messages: Type.Array(Type.Object({ role: Type.String(), content: Type.Union([Type.String(), Type.Array(Type.Object({ type: Type.String(), text: Type.Optional(Type.String()) }))]) })),
});

/** The texts of the user messages in one request body. */
const userTexts = (body: string): string[] =>
	Value.Parse(RequestBody, JSON.parse(body))
		.messages.filter((message) => message.role === "user")
		.flatMap((message) => (Array.isArray(message.content) ? message.content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])) : [message.content]));

/** The seconds of play into the run that an event's text gives in front. */
const playedS = (text: string | undefined): number => {
	const [, hours, minutes, seconds] = /^\[\d{2}:\d{2}:\d{2}, (\d+):(\d{2}):(\d{2}) into the run\] /.exec(text ?? "") ?? [];

	return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
};

test("property: a run ends idle once neither a turn nor a bash command has run for its idle limit, and its outcome has the idle time and the time of the last turn; the objective is in the system prompt and the first message is the start of the run, at no time played; the post-run turn follows the idle end, saying the time played to it", async () => {
	await hegel.testAsync(
		async (tc) => {
			const replyMs = tc.draw(gs.integers({ minValue: 0, maxValue: 1000 }));
			const sleepS = tc.draw(gs.sampledFrom([null, 0.2, 1.6]));
			const bodies: string[] = [];

			const service = Bun.serve({
				port: 0,
				idleTimeout: 30,
				fetch: async (request) => {
					const body = await request.text();

					bodies.push(body);
					await Bun.sleep(replyMs);

					return bodies.length === 1 && sleepS !== null ? reply({ type: "tool_use", name: "bash", input: { command: `sleep ${sleepS}`, async: true } }) : reply({ type: "text", text: "ok" });
				},
			});

			const root = realpathSync(mkdtempSync(join(tmpdir(), "idle-test-")));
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
					aiConfig: { aliases: { main: { route: "anthropic", model: "claude-haiku-5-5" } } },
					env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${service.port}`, ANTHROPIC_API_KEY: "test-key" },
					unshare: hostUnshare,
					objective: "wait",
					model: "main",
					seconds: 60,
					set: SIM_SET,
					disabled: [],
					idleMs: IDLE_MS,
					startEnv: (layout) => hostEnv(layout.workspace),
				});

				const { outcome, layout, failures } = ran.unwrap();
				const busyS = (sleepS === null ? replyMs : replyMs + Math.max(sleepS * 1000, replyMs) + replyMs) / 1000;

				expect(failures).toEqual([]);
				expect(outcome.ended).toBe("idle");
				expect((performance.now() - start) / 1000).toBeGreaterThanOrEqual(busyS + IDLE_MS / 1000);
				expect(outcome.idleS).toBeGreaterThanOrEqual(IDLE_MS / 1000 - 0.1);
				expect(outcome.lastTurnS).toBeGreaterThanOrEqual(busyS - 0.1);
				expect(JSON.parse(readFileSync(layout.manifest, "utf8")).outcome).toEqual(outcome);
				const [started] = userTexts(bodies[0] ?? "{}");
				const over = userTexts(bodies.at(-1) ?? "{}").find((text) => untimed(text) === RUN_OVER);

				expect(userTexts(bodies[0] ?? "{}").map(untimed)).toEqual([RUN_STARTED]);
				expect(playedS(started)).toBe(0);
				expect(bodies[0]).toContain("Objective: wait");
				expect(bodies.filter((body) => userTexts(body).some((text) => untimed(text) === RUN_OVER))).toHaveLength(1);
				expect(Math.abs(playedS(over) - ((outcome.lastTurnS ?? 0) + IDLE_MS / 1000))).toBeLessThanOrEqual(1.5);
			} finally {
				sim.stop();
				await service.stop(true);
				rmSync(root, { recursive: true, force: true });
			}
		},
		{ testCases: 5 },
	);
}, 120_000);

test("a run whose bash command could not start, as its environment threw, still ends idle", async () => {
	let requests = 0;

	const service = Bun.serve({
		port: 0,
		idleTimeout: 30,
		fetch: () => (++requests === 1 ? reply({ type: "tool_use", name: "bash", input: { command: "true", async: false } }) : reply({ type: "text", text: "ok" })),
	});

	const root = realpathSync(mkdtempSync(join(tmpdir(), "idle-test-")));
	const sim = new GameSim({ clock: systemClock, world: new World() });

	void sim.start();

	try {
		const throwing = async (workspace: string) =>
			Object.assign(await hostEnv(workspace), {
				exec: () => {
					throw new Error("the environment's channel closed");
				},
			});

		const ran = await runAgent({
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
			seconds: 30,
			set: SIM_SET,
			disabled: [],
			idleMs: IDLE_MS,
			startEnv: (layout) => throwing(layout.workspace),
		});

		expect(requests).toBeGreaterThanOrEqual(2);
		expect(ran.unwrap().outcome.ended).toBe("idle");
	} finally {
		sim.stop();
		await service.stop(true);
		rmSync(root, { recursive: true, force: true });
	}
}, 60_000);
