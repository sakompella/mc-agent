// Runs one scripted episode on SQLite, for the kill and resume test. Usage: bun episode-child.ts <store> <inputs-file>
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Frame, type Game, systemClock } from "../../src/bridge.ts";
import type { InputBody } from "../../src/controls.ts";
import { runEpisode } from "../../src/run.ts";
import { done, forward, pngOf, scriptedModel } from "../support.ts";

const [store, inputsFile] = process.argv.slice(2) as [string, string];
const FORWARDS = 6;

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

const { models, ref } = scriptedModel([...Array.from({ length: FORWARDS }, () => forward(500)), done]);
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
console.log(`outcome: ${result.outcome}`);
