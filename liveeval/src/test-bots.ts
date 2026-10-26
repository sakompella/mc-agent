import { type ChildProcess, spawn } from "node:child_process";
import { openSync } from "node:fs";
import { Context, Effect, Layer } from "effect";
import type { Bot } from "./bench-tasks.ts";

/** A test bot the evaluator runs for a run: `go` starts its lines, `stop` ends its process. */
export interface TestBot {
	readonly name: string;
	readonly go: Effect.Effect<void>;
	readonly stop: Effect.Effect<void>;
}

const STOP_WAIT = "10 seconds";

const exited = (child: ChildProcess): Effect.Effect<void> =>
	child.exitCode !== null || child.signalCode !== null ? Effect.void : Effect.callback<void>((resume) => void child.once("exit", () => resume(Effect.void)));

export class TestBots extends Context.Service<TestBots, { start(bot: Bot, runDir: string): Effect.Effect<TestBot> }>()("lamo/liveeval/TestBots") {
	/**
	 * Each bot is `testbots/src/bench-bot.ts` in a process of its own, so a mineflayer crash stays out of the evaluator. It joins the set's
	 * server, logs to `<run dir>/<name>.log`, and starts its lines when it reads `go`; closing its stdin ends it.
	 */
	static readonly layer = (testbots: string, server: { readonly host: string; readonly port: number }): Layer.Layer<TestBots> =>
		Layer.succeed(
			TestBots,
			TestBots.of({
				start: (bot, runDir) =>
					Effect.sync(() => {
						const script = JSON.stringify({ lines: bot.lines.map((line) => ({ at_s: line.at_s, text: line.text })) });
						const flags = ["--name", bot.name, "--host", server.host, "--port", String(server.port), "--logs", `${runDir}/bots`, "--script", script];
						const log = openSync(`${runDir}/${bot.name}.log`, "w");
						const child = spawn("bun", ["run", "src/bench-bot.ts", ...flags], { cwd: testbots, stdio: ["pipe", log, log] });

						return {
							name: bot.name,
							go: Effect.sync(() => void child.stdin?.write("go\n")),
							stop: Effect.gen(function* () {
								yield* Effect.sync(() => child.stdin?.end());
								const done = yield* Effect.raceFirst(Effect.as(exited(child), true), Effect.as(Effect.sleep(STOP_WAIT), false));

								if (!done) {
									child.kill("SIGKILL");
									yield* exited(child);
								}
							}),
						};
					}),
			}),
		);
}
