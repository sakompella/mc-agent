// Runs one scripted episode on SQLite, for the kill and resume tests. Usage: bun episode-child.ts <store> <inputs-file>
// FORWARDS and PULSE_MS (500 or 1000) choose the script.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Frame, type Game, systemClock } from "../../src/bridge.ts";
import type { InputBody } from "../../src/controls.ts";
import { runEpisode } from "../../src/run.ts";
import { done, forward, pngOf, scriptedModel } from "../support.ts";

const [store, inputsFile] = process.argv.slice(2) as [string, string];
const FORWARDS = Number(process.env.FORWARDS ?? 6);
const PULSE = Number(process.env.PULSE_MS ?? 500) as 500 | 1000;

/** Frame ids come from the inputs file, so a restarted process sees the world its predecessor left. */
const game: Game = {
	async newestFrame(): Promise<Frame> {
		const sent = existsSync(inputsFile) ? readFileSync(inputsFile, "utf8").split("\n").filter(Boolean).length : 0;
		return { id: sent + 1, png: pngOf(sent), ageMsAtFetch: 5, fetchedAtMs: Date.now() };
	},
	async sendInput(body: InputBody | { release_all: true }) {
		appendFileSync(inputsFile, `${JSON.stringify(body)}\n`);
	},
};

const { models, ref } = scriptedModel([...Array.from({ length: FORWARDS }, () => forward(PULSE)), done]);
const result = await runEpisode({
	storage: await openNodeSqliteStorage(store),
	models,
	model: ref,
	thinkingLevel: "medium",
	game,
	clock: systemClock,
	episode: { objective: "resume test", seconds: 120, maxSteps: 50, logPath: `${store}.jsonl` },
	onProgress: (line) => console.error(line),
});
const doneEvents = result.entries.flatMap((e) => e.model ?? []).filter((m) => m.role === "user" && typeof m.content !== "string" && m.content.some((b) => b.type === "text" && b.text.startsWith("done: id "))).length;
console.error(`done events: ${doneEvents}`);
console.log(`outcome: ${result.outcome}`);
