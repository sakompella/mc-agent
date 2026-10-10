import { join } from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT } from "./paths.ts";
import { MOVEMENT_BACKENDS, type MovementBackend, runEpisode } from "./live/episode.ts";
import { Harness } from "./sim/harness.ts";

const USAGE = `usage: bun run src/main.ts "<objective>" [--seconds N] [--log FILE] [--movement decider|haiku] [--bridge-url URL] [--bridge-token-file FILE]
       bun run src/main.ts --sim [--minutes N] [--store FILE]
Live: the agent plays the real game through the lamo bridge. The objective is the owner's first message. The episode ends after
--seconds (default 60), when the agent claims it is done, or on SIGINT or SIGTERM. The last stdout line is "outcome: reached|time|stopped".
The run directory is $LAMO_RUN_DIR, else logs/runs/<time>-<label>; $LAMO_RUN_CONTEXT (a JSON object) goes into its manifest.
--movement picks the movement controller: the Perplexity Decider (default) or Claude Haiku 5.5 with structured outputs.
--sim: the agent in the simulator, with a scripted model, on a virtual clock.`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		sim: { type: "boolean", default: false },
		minutes: { type: "string", default: "10" },
		store: { type: "string" },
		seconds: { type: "string", default: "60" },
		log: { type: "string" },
		movement: { type: "string", default: "decider" },
		"bridge-url": { type: "string", default: "http://127.0.0.1:8766" },
		"bridge-token-file": { type: "string", default: join(REPO_ROOT, "run", "bridge-token") },
	},
});

const fail = (message: string): never => {
	console.error(`${message}\n${USAGE}`);
	process.exit(2);
};

async function simulate(): Promise<void> {
	const h = await Harness.create({ file: values.store, world: [{ at: 4 * 60_000, kind: "die" }] });
	await h.start();
	await h.run(Number(values.minutes) * 60_000);
	const { state } = h.runtime;
	console.log(`simulated ${values.minutes} minutes: ${state.cursor} events, ${state.turns.total} agent turns, ${state.compactions} compactions, ${h.claims.length} claims, wood ${h.world.wood}`);
	await h.finish();
}

async function live(): Promise<void> {
	const objective = positionals.join(" ").trim();
	const seconds = Number(values.seconds);
	const movement = MOVEMENT_BACKENDS.find((b): b is MovementBackend => b === values.movement);

	if (objective === "") fail("no objective");

	if (!Number.isFinite(seconds) || seconds <= 0) fail("--seconds must be a positive number");

	if (movement === undefined) fail(`--movement must be one of ${MOVEMENT_BACKENDS.join(", ")}`);
	const outcome = await runEpisode({ objective, seconds, log: values.log ?? null, movement: movement ?? "decider", bridgeUrl: values["bridge-url"], tokenFile: values["bridge-token-file"], argv: process.argv.slice(2) });
	await new Promise<void>((resolve) => process.stdout.write(`outcome: ${outcome}\n`, () => resolve()));
	process.exit(0);
}

await (values.sim ? simulate() : live());
