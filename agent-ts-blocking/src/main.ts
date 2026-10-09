import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Bridge, BRIDGE_URL, REPO_ROOT, systemClock } from "./bridge.ts";
import { apiKeyFromModelsFile, CALL_LIMIT_MS, createEndpointModels, ENDPOINT_URL, SONNET_5_5 } from "./model.ts";
import { DEFAULT_PROMPT, loadPrompts } from "./prompt.ts";
import { runEpisode } from "./run.ts";

const STORE_DIR = join(REPO_ROOT, "logs", "agent-ts-blocking");
const DEFAULT_SECONDS = 60;
const DEFAULT_MAX_STEPS = 200;

const USAGE = `usage: bun run src/main.ts "<objective>" [--seconds N] [--log FILE] [--store FILE] [--max-steps N] [--endpoint-url URL] [--bridge-url URL] [--prompt NAME]
       bun run src/main.ts --resume <store-file | latest>
The last stdout line is "outcome: reached|time|steps|stopped".`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		seconds: { type: "string" },
		log: { type: "string" },
		store: { type: "string" },
		resume: { type: "string" },
		prompt: { type: "string", default: DEFAULT_PROMPT },
	"endpoint-url": { type: "string", default: ENDPOINT_URL },
		"bridge-url": { type: "string", default: BRIDGE_URL },
		"max-steps": { type: "string", default: String(DEFAULT_MAX_STEPS) },
	},
});

const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const latestStore = (): string => {
	const files = readdirSync(STORE_DIR).filter((f) => f.endsWith(".sqlite")).map((f) => join(STORE_DIR, f));
	const newest = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
	if (newest === undefined) throw new Error(`no episode in ${STORE_DIR}`);
	return newest;
};

const objective = positionals.join(" ");
if (values.resume === undefined && objective === "") {
	console.error(USAGE);
	process.exit(2);
}
mkdirSync(STORE_DIR, { recursive: true });
const resuming = values.resume !== undefined;
const storePath = resuming ? (values.resume === "latest" ? latestStore() : values.resume!) : (values.store ?? join(STORE_DIR, `${stamp()}.sqlite`));
const { models, ref } = createEndpointModels(SONNET_5_5, apiKeyFromModelsFile(), loadPrompts(undefined, values.prompt!), values["endpoint-url"]!, CALL_LIMIT_MS);
const game = new Bridge(values["bridge-url"]!);

const stopOnSignal = (signal: NodeJS.Signals) => () => {
	console.error(`${signal}: releasing keys; run --resume ${storePath} to continue`);
	void game.sendInput({ release_all: true }).finally(() => process.exit(130));
};
process.on("SIGINT", stopOnSignal("SIGINT"));
process.on("SIGTERM", stopOnSignal("SIGTERM"));

const result = await runEpisode({
	storage: await openNodeSqliteStorage(storePath),
	models,
	model: ref,
	thinkingLevel: SONNET_5_5.effort,
	game,
	clock: systemClock,
	episode: resuming
		? undefined
		: {
				objective,
				seconds: Number(values.seconds ?? DEFAULT_SECONDS),
				maxSteps: Number(values["max-steps"]),
				logPath: values.log ?? join(REPO_ROOT, "logs", "agent", `${stamp()}-ts.jsonl`),
			},
	onProgress: (line) => console.error(line),
});
console.error(`store: ${storePath}\nlog: ${result.state.logPath}\nsteps: ${result.state.step}`);
console.log(`outcome: ${result.outcome}`);
