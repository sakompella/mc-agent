import { mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { readFileSync } from "node:fs";
import { Bridge, BRIDGE_URL, REPO_ROOT, systemClock, TOKEN_FILE } from "./bridge.ts";
import { apiKeyFromModelsFile, MODEL_SPECS, type ModelName, ENDPOINT_URL, endpointBrain } from "./model.ts";
import { loadPrompts, PROMPTS_DIR } from "./prompt.ts";
import { runEpisode } from "./run.ts";
import { steerFileOf } from "./steer.ts";

const STORE_DIR = join(REPO_ROOT, "logs", "agent-ts");
const DEFAULT_SECONDS = 60;
const DEFAULT_MAX_STEPS = 200;

const USAGE = `usage: bun run src/main.ts "<objective>" [--seconds N] [--model sonnet|sonnet-low|haiku] [--log FILE] [--store FILE] [--max-steps N]
         [--prompt v01] [--prompts-dir DIR] [--endpoint-url URL] [--bridge-url URL] [--bridge-token-file FILE]
       bun run src/main.ts --resume <store-file | latest>
The last stdout line is "outcome: reached|time|steps|stopped".`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		seconds: { type: "string" },
		model: { type: "string", default: "sonnet" },
		log: { type: "string" },
		store: { type: "string" },
		resume: { type: "string" },
		"max-steps": { type: "string", default: String(DEFAULT_MAX_STEPS) },
		prompt: { type: "string", default: "v01" },
		"prompts-dir": { type: "string", default: PROMPTS_DIR },
		"endpoint-url": { type: "string", default: ENDPOINT_URL },
		"bridge-url": { type: "string", default: BRIDGE_URL },
		"bridge-token-file": { type: "string", default: TOKEN_FILE },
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
if (!(values.model! in MODEL_SPECS)) {
	console.error(`unknown model ${values.model}; use ${Object.keys(MODEL_SPECS).join(" or ")}`);
	process.exit(2);
}

mkdirSync(STORE_DIR, { recursive: true });
const resuming = values.resume !== undefined;
const storePath = resuming ? (values.resume === "latest" ? latestStore() : values.resume!) : (values.store ?? join(STORE_DIR, `${stamp()}.sqlite`));
const spec = MODEL_SPECS[values.model as ModelName];
const brain = endpointBrain(apiKeyFromModelsFile(), values["endpoint-url"]);
const game = new Bridge(values["bridge-url"], readFileSync(values["bridge-token-file"]!, "utf8").trim());
console.error(`steer: echo "..." >> ${steerFileOf(storePath)}`);

const stopOnSignal = (signal: NodeJS.Signals) => () => {
	console.error(`${signal}: releasing keys; run --resume ${storePath} to continue`);
	void game.sendInput({ release_all: true }).finally(() => process.exit(130));
};
process.on("SIGINT", stopOnSignal("SIGINT"));
process.on("SIGTERM", stopOnSignal("SIGTERM"));

const result = await runEpisode({
	storage: await openNodeSqliteStorage(storePath),
	brain,
	model: spec,
	prompts: loadPrompts(values["prompts-dir"], values.prompt),
	game,
	clock: systemClock,
	steerFile: steerFileOf(storePath),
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
