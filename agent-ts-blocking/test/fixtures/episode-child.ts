// Runs one scripted episode on SQLite against a fake endpoint, for the kill and resume test. Usage: bun episode-child.ts <store> <inputs-file>
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Frame, type Game, systemClock } from "../../src/bridge.ts";
import type { InputBody } from "../../src/controls.ts";
import { runEpisode } from "../../src/run.ts";
import { createEndpointModels, SONNET_5_5 } from "../../src/model.ts";
import { loadPrompts } from "../../src/prompt.ts";
import { startFakeEndpoint } from "../fake-endpoint.ts";
import { pngOf } from "../support.ts";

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

const pulsesSent = () => (existsSync(inputsFile) ? readFileSync(inputsFile, "utf8").split("\n").filter((l) => l.includes("hold")).length : 0);
const endpoint = startFakeEndpoint(() => ({
	text: JSON.stringify(pulsesSent() < FORWARDS ? { control: "forward", duration_ms: 500, reason: "go" } : { control: "done", reason: "there" }),
}));
const { models, ref } = createEndpointModels(SONNET_5_5, "test-key", loadPrompts(), endpoint.url);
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
endpoint.stop();
console.log(`outcome: ${result.outcome}`);
