// Runs one scripted episode on SQLite, for the kill and resume tests. Usage: bun episode-child.ts <store> <inputs-file>
// FORWARDS and PULSE_MS (500 or 1000) choose the script.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Frame, type Game, systemClock } from "../../src/bridge.ts";
import type { InputBody } from "../../src/controls.ts";
import { type Brain, SONNET_5_5 } from "../../src/model.ts";
import { runEpisode } from "../../src/run.ts";
import { done, FIXTURE_PROMPTS, forward, pngOf, USAGE } from "../support.ts";

const [store, inputsFile] = process.argv.slice(2) as [string, string];
const FORWARDS = Number(process.env.FORWARDS ?? 6);
const PULSE = Number(process.env.PULSE_MS ?? 500) as 500 | 1000;

const sent = () => (existsSync(inputsFile) ? readFileSync(inputsFile, "utf8").split("\n").filter(Boolean).length : 0);

/** Frame ids come from the inputs file, so a restarted process sees the world its predecessor left. */
const game: Game = {
	async newestFrame(): Promise<Frame> {
		return { id: sent() + 1, png: pngOf(sent()), ageMsAtFetch: 5, fetchedAtMs: Date.now() };
	},
	async sendInput(body: InputBody | { release_all: true }) {
		appendFileSync(inputsFile, `${JSON.stringify(body)}\n`);
	},
};

/** The script is picked by the number of pulses already sent, so it behaves the same after a restart. */
const script = [...Array.from({ length: FORWARDS }, () => forward(PULSE)), done];
const pulsesSent = () => (existsSync(inputsFile) ? readFileSync(inputsFile, "utf8").split("\n").filter((l) => l.includes("hold")).length : 0);
const scripted: Brain = async () => ({ text: script[Math.min(pulsesSent(), script.length - 1)]!, usage: USAGE });
const result = await runEpisode({
	storage: await openNodeSqliteStorage(store),
	game,
	clock: systemClock,
	brain: scripted,
	model: SONNET_5_5,
	prompts: FIXTURE_PROMPTS,
	episode: { objective: "resume test", seconds: 120, maxSteps: 50, logPath: `${store}.jsonl` },
	onProgress: (line) => console.error(line),
});
console.error(`decisions: ${result.state.lines.length}`);
console.log(`outcome: ${result.outcome}`);
