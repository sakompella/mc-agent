import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { claudeEndpoint } from "../../sandbox/src/models/claude.ts";
import { REPO_ROOT } from "../../sandbox/src/models/paths.ts";
import { ACTION_MODES, INSTINCT_BACKENDS, MOVEMENT_BACKENDS, objectiveOpening, runEpisode } from "./live/episode.ts";
import { PNG_LEVELS } from "../../sandbox/src/bridge/bridge-port.ts";
import { claudeModels, preflight, preflightExitCode } from "./live/preflight.ts";
import { ASKABLE_AHEAD, DEFAULT_FROM, GRID_FROM } from "../../sandbox/src/bridge/height-grid.ts";
import { Harness } from "./sim/harness.ts";

const USAGE = `usage: bun run start "<objective>" [--seconds N] [--log FILE] [--mind MODEL] [--mode cruise|careful] [--instinct decider|decider-flash|mercury|haiku] [--movement sonnet|haiku] [--height-grid [--no-grid-names] [--grid-ahead 5-10] [--grid-from 0|1]] [--crosshair] [--entities] [--stop-hands-back] [--scan-hands-back 90-1080] [--mind-observe-seconds 1-300] [--search-guidance] [--look-around] [--reconsider-ends-turn] [--png-level 0-9] [--max-pause-minutes N] [--bridge-url URL] [--bridge-token-file FILE]
       bun run start --session [--init FILE] [--seconds N] [--mind MODEL] [--mode cruise|careful] [--instinct decider|decider-flash|mercury|haiku] [--movement sonnet|haiku] [--height-grid [--no-grid-names] [--grid-ahead 5-10] [--grid-from 0|1]] [--crosshair] [--entities] [--stop-hands-back] [--scan-hands-back 90-1080] [--mind-observe-seconds 1-300] [--search-guidance] [--look-around] [--reconsider-ends-turn] [--png-level 0-9] [--max-pause-minutes N]
       bun run start --sim [--minutes N] [--store FILE]
       bun run start --preflight [--mind MODEL] [--instinct ...] [--movement ...] [any run flag]
Live: the agent plays the real game through the lamo bridge. The objective, with a request to say when it is done, is the opening message. The episode ends after
--seconds (default 60), when the agent claims it is done, or on SIGINT or SIGTERM. The last stdout line is "outcome: reached|time|stopped|rate-limited".
A 429 or 529 from a model service is waited out (its Retry-After, else 2 s doubling to 60 s) and the request sent again. While it waits the run is paused:
every key is released, no controller decides and --seconds stops counting. Paused for --max-pause-minutes in all (default 15), the run ends as rate-limited.
--session: an open session with no objective. A claim does not end it; only --seconds or a signal does.
--init: the text of this file, without its final newline, is the opening message of a session. Without it the opening message is empty.
Chat: every chat message the game client receives reaches the agent once as a chat event, and the agent's say tool goes to game chat through the mod.
The run directory is $LAMO_RUN_DIR, else logs/runs/<time>-<label>; $LAMO_RUN_CONTEXT (a JSON object) goes into its manifest.
--mind accepts any model id through the Anthropic-compatible endpoint, with adaptive thinking and medium effort. opus (default) and sonnet alias Claude Opus 5.5 and Claude Sonnet 5.5. Use Opus for serious live tests; Sonnet is fine for intermediate steps. With sonnet and --mode careful --movement sonnet, every model is Sonnet.
--mode picks the action mode the run starts in: careful (default), where movement chooses each bounded action, or cruise, where the drive keeps going and instinct updates it.
--instinct picks instinct, used in cruise: Perplexity Decider v1.2 (default), Perplexity Decider Flash v1.2 or Inception Mercury Decide (the same service and request) or Claude Haiku 5.5 with structured outputs as its stand-in.
--movement picks movement, used in careful and for its look-ins on cruise: Claude Sonnet 5.5 (default) or Claude Haiku 5.5, each with adaptive thinking and medium effort. Both go through the Claude endpoint.
--height-grid: give the main model and the movement controller the mod's height grid of the ground ahead with each picture. Off by default.
--no-grid-names: omit the cell names that --height-grid includes by default. --grid-names is still accepted; needs --height-grid.
--grid-ahead: with --height-grid, the grid reaches this many blocks ahead, 5 to 10, instead of 5 (the legend says how many). Off by default; needs --height-grid.
--grid-from: with --height-grid, start with rank 0 to include your own column and its neighbours, or 1 (default). Uses the same current-frame rays; unseen cells stay ?.
--crosshair: the same for the crosshair target: the name of the block, fluid or entity under the crosshair, and its distance up to 12 blocks. Off by default.
--entities: the same for the entities in view: their kinds, where they sit on the screen and their distance up to 12 blocks. Off by default.
--stop-hands-back: a test switch for cruise. When instinct chooses stop, it hands the instruction back to the mind instead of staying in place under it. Off by default.
--scan-hands-back: a test switch. Once instinct and movement together have asked to turn the camera this many degrees under one instruction without a step or a drive, the answer that would turn further hands the instruction back to the mind. Off by default.
--search-guidance: append a few general search sentences to the mind standing text. Off by default; no automatic input, mode change or observation.
--look-around: a test switch. The mind gets one more tool, look_around: it turns the camera right 90 degrees four times and returns one picture after each turn in one event. Off by default.
--reconsider-ends-turn: a test switch. A successful reconsider call ends the mind's turn, as an async tool does, so it cannot call reconsider again and again within one turn. Off by default.
--png-level: the zlib level 0-9 the mod compresses each frame PNG with. Every level gives the same pixels; only size and encode time change. Default: the mod's, level 1.
--sim: the agent in the simulator, with a scripted model, on a virtual clock.
--preflight: no run. One smallest request to each Claude model the other flags would use (not the Decider services), one line per model on stdout; exit 0 when all answered, 75 when one refused with 429 or 529, else 1.`;

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		sim: { type: "boolean", default: false },
		preflight: { type: "boolean", default: false },
		session: { type: "boolean", default: false },
		init: { type: "string" },
		minutes: { type: "string", default: "10" },
		store: { type: "string" },
		seconds: { type: "string", default: "60" },
		"max-pause-minutes": { type: "string", default: "15" },
		log: { type: "string" },
		mind: { type: "string", default: "opus" },
		mode: { type: "string", default: "careful" },
		instinct: { type: "string", default: "decider" },
		movement: { type: "string", default: "sonnet" },
		"height-grid": { type: "boolean", default: false },
		"grid-names": { type: "boolean", default: false },
		"no-grid-names": { type: "boolean", default: false },
		"grid-ahead": { type: "string" },
		"grid-from": { type: "string" },
		crosshair: { type: "boolean", default: false },
		entities: { type: "boolean", default: false },
		"stop-hands-back": { type: "boolean", default: false },
		"scan-hands-back": { type: "string" },
		"mind-observe-seconds": { type: "string" },
		"search-guidance": { type: "boolean", default: false },
		"look-around": { type: "boolean", default: false },
		"reconsider-ends-turn": { type: "boolean", default: false },
		"png-level": { type: "string" },
		"bridge-url": { type: "string", default: "http://127.0.0.1:8766" },
		"bridge-token-file": { type: "string", default: join(REPO_ROOT, "run", "bridge-token") },
	},
});

const fail = (message: string): never => {
	console.error(`${message}\n${USAGE}`);
	process.exit(2);
};

const readInit = (file: string): string => {
	try {
		return readFileSync(file, "utf8").trimEnd();
	} catch {
		return fail(`--init: cannot read ${file}`);
	}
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
	const given = positionals.join(" ").trim();
	const seconds = Number(values.seconds);
	const maxPauseMinutes = Number(values["max-pause-minutes"]);
	const mind = values.mind;
	const actionMode = ACTION_MODES.find((m) => m === values.mode);
	const instinct = INSTINCT_BACKENDS.find((b) => b === values.instinct);
	const movement = MOVEMENT_BACKENDS.find((b) => b === values.movement);
	const pngLevel = values["png-level"] === undefined ? null : PNG_LEVELS.find((l) => String(l) === values["png-level"]);

	if (values.session && given !== "") fail("an open session has no objective");

	if (values.init !== undefined && !values.session) fail("--init needs --session");

	if (values["grid-names"] && !values["height-grid"]) fail("--grid-names needs --height-grid");

	if (values["grid-ahead"] !== undefined && !values["height-grid"]) fail("--grid-ahead needs --height-grid");
	const gridAhead = values["grid-ahead"] === undefined ? null : ASKABLE_AHEAD.find((k) => String(k) === values["grid-ahead"]);

	if (gridAhead === undefined) return fail(`--grid-ahead must be an integer from ${ASKABLE_AHEAD[0]} to ${ASKABLE_AHEAD.at(-1)}`);

	if (values["grid-from"] !== undefined && !values["height-grid"]) fail("--grid-from needs --height-grid");
	const gridFrom = values["grid-from"] === undefined ? DEFAULT_FROM : GRID_FROM.find((k) => String(k) === values["grid-from"]);

	if (gridFrom === undefined) return fail("--grid-from must be 0 or 1");

	if (!values.session && given === "") fail("no objective");
	const objective = values.session ? null : given;
	const opening = values.init !== undefined ? readInit(values.init) : objective === null ? "" : objectiveOpening(objective);

	if (!Number.isFinite(seconds) || seconds <= 0) fail("--seconds must be a positive number");

	if (!Number.isFinite(maxPauseMinutes) || maxPauseMinutes < 0) fail("--max-pause-minutes must be a number of minutes, 0 or more");

	if (values.movement === "decider") fail("--movement decider is gone: the Decider is instinct now. Use --mode cruise --instinct decider, or --mode careful --movement sonnet|haiku");

	if (mind.trim() === "") return fail("--mind must be a non-empty model id or opus|sonnet");

	if (actionMode === undefined) return fail(`--mode must be one of ${ACTION_MODES.join(", ")}`);

	if (instinct === undefined) return fail(`--instinct must be one of ${INSTINCT_BACKENDS.join(", ")}`);

	if (movement === undefined) return fail(`--movement must be one of ${MOVEMENT_BACKENDS.join(", ")}`);

	if (pngLevel === undefined) return fail("--png-level must be an integer from 0 to 9");
	const observeSeconds = values["mind-observe-seconds"] === undefined ? null : Number(values["mind-observe-seconds"]);

	if (observeSeconds !== null && (!Number.isFinite(observeSeconds) || observeSeconds < 1 || observeSeconds > 300)) return fail("--mind-observe-seconds must be a number from 1 to 300");
	const scanHandsBackDegrees = values["scan-hands-back"] === undefined ? null : Number(values["scan-hands-back"]);

	if (scanHandsBackDegrees !== null && (!Number.isFinite(scanHandsBackDegrees) || scanHandsBackDegrees < 90 || scanHandsBackDegrees > 1080)) return fail("--scan-hands-back must be a number of degrees from 90 to 1080");
	const endpoint = claudeEndpoint();

	if (endpoint.isErr()) return fail(endpoint.error.message);
	const outcome = await runEpisode({ objective, opening, seconds, maxPauseMinutes, log: values.log ?? null, mind, actionMode, instinct, movement, endpoint: endpoint.value, heightGrid: values["height-grid"], gridNames: values["height-grid"] && !values["no-grid-names"], gridAhead, gridFrom, crosshair: values.crosshair, entities: values.entities, stopHandsBack: values["stop-hands-back"], scanHandsBackDegrees, mindObserveSeconds: observeSeconds, searchGuidance: values["search-guidance"], lookAround: values["look-around"], reconsiderEndsTurn: values["reconsider-ends-turn"], pngLevel, bridgeUrl: values["bridge-url"], tokenFile: values["bridge-token-file"], argv: process.argv.slice(2) });
	await new Promise<void>((resolve) => process.stdout.write(`outcome: ${outcome}\n`, () => resolve()));
	process.exit(0);
}

async function checkModels(): Promise<void> {
	const instinct = INSTINCT_BACKENDS.find((b) => b === values.instinct);
	const movement = MOVEMENT_BACKENDS.find((b) => b === values.movement);

	if (values.mind.trim() === "") return fail("--mind must be a non-empty model id or opus|sonnet");

	if (instinct === undefined) return fail(`--instinct must be one of ${INSTINCT_BACKENDS.join(", ")}`);

	if (movement === undefined) return fail(`--movement must be one of ${MOVEMENT_BACKENDS.join(", ")}`);
	const endpoint = claudeEndpoint();

	if (endpoint.isErr()) return fail(endpoint.error.message);
	const answers = await preflight(endpoint.value, claudeModels(values.mind, movement, instinct));
	const lines = answers.map(({ model, status, error }) => `${model}: ${status ?? error}\n`).join("");
	await new Promise<void>((resolve) => process.stdout.write(lines, () => resolve()));
	process.exit(preflightExitCode(answers));
}

await (values.sim ? simulate() : values.preflight ? checkModels() : live());
