import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Bridge, BRIDGE_URL, REPO_ROOT, systemClock, TOKEN_FILE } from "./bridge.ts";
import { DEFAULT_LOOP } from "./config.ts";
import { localIso } from "./log.ts";
import { newManifest } from "./manifest.ts";
import { apiKeyFromModelsFile, MODEL_SPECS, type ModelName, ENDPOINT_URL, endpointBrain } from "./model.ts";
import { loadPrompts, PROMPTS_DIR } from "./prompt.ts";
import { runEpisode } from "./run.ts";
import { RunLog } from "./runlog.ts";
import { steerFileOf } from "./steer.ts";
import { retireStore } from "./store.ts";

const STORE_DIR = join(REPO_ROOT, "logs", "agent-ts");
const RUNS_DIR = join(REPO_ROOT, "logs", "runs");
const DEFAULT_SECONDS = 60;
const DEFAULT_MAX_STEPS = 200;

const USAGE = `usage: bun run src/main.ts "<objective>" [--seconds N] [--model sonnet|sonnet-v01|sonnet-low|haiku] [--log FILE] [--store FILE] [--max-steps N]
         [--run-dir DIR] [--label NAME] [--keep-store] [--prompt v01] [--prompts-dir DIR] [--endpoint-url URL] [--bridge-url URL] [--bridge-token-file FILE]
       bun run src/main.ts --resume <store-file | latest>
       bun run src/main.ts --resume <store-file | latest> --abandon
The last stdout line is "outcome: reached|time|steps|stopped".
The run directory is --run-dir, else $CLEF_RUN_DIR, else logs/runs/<time>-<label>. $CLEF_RUN_CONTEXT (a JSON object) goes into its manifest.json.
When the episode ends, its store is exported to text in the run directory, verified, and deleted. --keep-store keeps it.
--abandon does that for a stopped or crashed run you will not resume.`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		seconds: { type: "string" },
		model: { type: "string", default: "sonnet" },
		log: { type: "string" },
		store: { type: "string" },
		resume: { type: "string" },
		abandon: { type: "boolean", default: false },
		"keep-store": { type: "boolean", default: false },
		"run-dir": { type: "string" },
		label: { type: "string" },
		"max-steps": { type: "string", default: String(DEFAULT_MAX_STEPS) },
		prompt: { type: "string", default: "v01" },
		"prompts-dir": { type: "string", default: PROMPTS_DIR },
		"endpoint-url": { type: "string", default: ENDPOINT_URL },
		"bridge-url": { type: "string", default: BRIDGE_URL },
		"bridge-token-file": { type: "string", default: TOKEN_FILE },
	},
});

const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const localStamp = () => localIso(Date.now()).slice(0, 19).replace(/\D/g, "").replace(/^(\d{8})/, "$1-");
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
if (values.abandon && values.resume === undefined) {
	console.error("--abandon needs --resume <store-file | latest>");
	process.exit(2);
}
if (!(values.model! in MODEL_SPECS)) {
	console.error(`unknown model ${values.model}; use ${Object.keys(MODEL_SPECS).join(" or ")}`);
	process.exit(2);
}

const parseContext = (text: string | undefined): Record<string, unknown> => {
	if (text === undefined || text === "") return {};
	const parsed: unknown = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("CLEF_RUN_CONTEXT must be a JSON object");
	return parsed as Record<string, unknown>;
};

mkdirSync(STORE_DIR, { recursive: true });
const resuming = values.resume !== undefined;
const storePath = resuming ? (values.resume === "latest" ? latestStore() : values.resume!) : (values.store ?? join(STORE_DIR, `${stamp()}.sqlite`));
const runDirFile = `${storePath}.rundir`;
const spec = MODEL_SPECS[values.model as ModelName];
const context = parseContext(process.env.CLEF_RUN_CONTEXT);
const label = values.label ?? (typeof context.label === "string" ? context.label : "manual");
const runDir = values["run-dir"] ?? process.env.CLEF_RUN_DIR ?? (resuming && existsSync(runDirFile) ? readFileSync(runDirFile, "utf8").trim() : join(RUNS_DIR, `${localStamp()}-${label}`));
const prompts = { dir: values["prompts-dir"]!, variant: values.prompt! };

const startedManifest = () =>
	newManifest({
		runId: basename(runDir),
		label,
		objective,
		nowMs: Date.now(),
		repoRoot: REPO_ROOT,
		argv: process.argv.slice(2),
		spec,
		prompts,
		limits: { seconds: Number(values.seconds ?? DEFAULT_SECONDS), maxSteps: Number(values["max-steps"]) },
		loop: DEFAULT_LOOP,
		context,
		store: storePath,
	});

if (values.abandon) {
	const runLog = new RunLog(runDir, JSON.parse(readFileSync(join(runDir, "manifest.json"), "utf8")));
	runLog.update({ status: "finished", outcome: "stopped", ended_at: localIso(Date.now()) });
	await retireStore(runLog, storePath, runDir);
	process.exit(0);
}

const runLog = new RunLog(runDir, startedManifest());
if (!resuming) {
	mkdirSync(runDir, { recursive: true });
	writeFileSync(runDirFile, `${runDir}\n`);
}
const brain = endpointBrain(apiKeyFromModelsFile(), values["endpoint-url"]);
const game = new Bridge(values["bridge-url"], readFileSync(values["bridge-token-file"]!, "utf8").trim());
console.error(`run: ${runDir}\nsteer: echo "..." >> ${steerFileOf(storePath)}`);

const stopOnSignal = (signal: NodeJS.Signals) => () => {
	console.error(`${signal}: releasing keys; run --resume ${storePath} to continue`);
	runLog.end({ outcome: null, steps: null });
	void game.sendInput({ release_all: true }).finally(() => process.exit(130));
};
process.on("SIGINT", stopOnSignal("SIGINT"));
process.on("SIGTERM", stopOnSignal("SIGTERM"));

const result = await runEpisode({
	storage: await openNodeSqliteStorage(storePath),
	brain,
	model: spec,
	prompts: loadPrompts(prompts.dir, prompts.variant),
	game,
	clock: systemClock,
	steerFile: steerFileOf(storePath),
	recorder: runLog,
	episode: resuming
		? undefined
		: {
				objective,
				seconds: Number(values.seconds ?? DEFAULT_SECONDS),
				maxSteps: Number(values["max-steps"]),
				logPath: values.log ?? join(runDir, "steps.jsonl"),
			},
	onProgress: (line) => console.error(line),
});
console.error(`store: ${storePath}\nlog: ${result.state.logPath}\nsteps: ${result.state.step}`);
if (!values["keep-store"] && result.outcome !== "stopped") await retireStore(runLog, storePath, runDir);
console.log(`outcome: ${result.outcome}`);
