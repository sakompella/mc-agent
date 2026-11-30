import { encodeSpec, gridReachOf, type LoadedSpec, loadSpec, type Play } from "../../liveeval/src/run-spec.ts";
import type { HelperRead } from "../../mcsdk/src/public.ts";
import { DEFAULT_READS, DEFAULT_SIGHT, type GridReach, helperReadOptions, sightReads } from "./helper-reads.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { Result } from "better-result";
import { systemClock } from "./bridge/clock.ts";
import { programmingBridgePort } from "./game.ts";
import { RATE_LIMIT_POLICY } from "./models/rate-limit.ts";
import { type BadSpec, brokerSocketAt, hostPath, imageRef, launch, loadImage, type SandboxSpec, workspaceUnder } from "./launcher.ts";
import { type Continued, runAgent } from "./agent.ts";
import { runProgram } from "./program.ts";
import { reconcile } from "./reconcile.ts";
import { teamAt } from "./team.ts";
import { newRunId, runLayout } from "./runtime.ts";
import type { StepFailure } from "./steps.ts";
import { hardenedText, pinTag } from "./seccomp.ts";
import sandboxImage from "../image.json";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin
  bun src/cli.ts program run --runs-root DIR [--image IMAGE] --bridge URL --token-file FILE [--run-id ID] [--ai-config FILE] [--player NAME] [--server ADDRESS] [--liveeval-set NAME] [--control-lease-ms MS] PROGRAM.ts
                                   make the run DIR/ID, start the broker on the bridge at URL with the token in FILE,
                                   and run PROGRAM.ts with bun run in a sandbox container until it ends; exit with its status.
                                   The program takes control itself (mcsdk.core.takeControl()) before it acts. The default helper reads are on, and the around read too, as the default sight is around.
                                   The broker presses respawn a second after each death.
  bun src/cli.ts agent --config SPEC [--ai-config FILE] --runs-root DIR [--image IMAGE] --bridge URL --token-file FILE [--run-id ID] [--player NAME] [--server ADDRESS] [--liveeval-set NAME] [--control-lease-ms MS] [--continue FILE] [--team-dir DIR]
                                   run the programming agent on the run spec SPEC (liveeval/src/run-spec.ts; a free play spec: its objective
                                   for its seconds of play, default 600), with the AI config the spec names or FILE (default ai-defaults.json).
                                   The other flags say where it runs: the run directory, the bridge, the player and server it plays on.
                                   Paused for rate limits for the spec's max_pause_minutes in all, it ends as rate-limited. When all its model calls
                                   together have cost the spec's spend_cap_usd (a free play spec names it), it ends as spend-capped.
                                   SIGUSR1 ends the run as finished; after it or the time cap the agent has a post-run turn to file
                                   papercuts and leave programs and notes for its later runs. SIGINT or SIGTERM stops it at once. --liveeval-set names the evaluator's set, for reconcile.
                                   --continue makes the run the next segment of a stopped one: FILE is JSON { from, why, played_s }, the earlier
                                   segment's run directory, why it stopped and the play time of the segments before; --config gives what is left
                                   --team-dir makes the run one player of a team (needs --player): DIR holds roster.json (a JSON array of { name })
                                   and shared/ (a directory every player's containers mount read-write at /team). Teammates talk in the game's chat.
  bun src/cli.ts reconcile RUN_DIR  settle a run whose runtime died: end its control session if it still holds the bridge, remove its containers,
                                   mark its open bash commands and executions and its running manifest interrupted, and print the arena restore
                                   when liveeval started it (--liveeval-set). Safe to run again. Refuses while the runtime lives
  bun src/cli.ts launch --workspace-root DIR --workspace DIR --sdk DIR --libraries DIR --socket PATH --image IMAGE [-- COMMAND...]
                                   run COMMAND in a sandbox container; exit with its status.
                                   DIR for --workspace must be a real directory below --workspace-root: podman
                                   changes the owner of all of it. --sdk and --libraries are mounted read-only;
                                   --libraries must hold an empty mcsdk directory for --sdk to mount over.
                                   PATH for --socket must be a unix socket, not a symlink to one
  bun src/cli.ts load TARBALL      load the images of a tarball from podman save into the store the launcher runs images from`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		"workspace-root": { type: "string" },
		workspace: { type: "string" },
		sdk: { type: "string" },
		libraries: { type: "string" },
		socket: { type: "string" },
		image: { type: "string", default: `${sandboxImage.name}:${sandboxImage.tag}` },
		"runs-root": { type: "string" },
		bridge: { type: "string" },
		"token-file": { type: "string" },
		"run-id": { type: "string" },
		"ai-config": { type: "string" },
		player: { type: "string" },
		server: { type: "string" },
		config: { type: "string" },
		"liveeval-set": { type: "string" },
		"control-lease-ms": { type: "string" },
		continue: { type: "string" },
		"team-dir": { type: "string" },
	},
});

const [command, ...rest] = positionals;

const failed = (message: string): number => {
	console.error(message);

	return 1;
};

/** Prints each cleanup step that failed, and answers the exit status: 1 if one did, else `code`. */
const reportFailures = (failures: readonly StepFailure[], code: number): number => {
	for (const { step, message } of failures) console.error(`cleanup step failed: ${step}: ${message}`);

	return failures.length > 0 ? 1 : code;
};

const controlLeaseMs = (): number | undefined => (values["control-lease-ms"] === undefined ? undefined : Number(values["control-lease-ms"]));

/** The mod takes a lease of 1 to 5000 ms. */
const leaseRefusal = (): string | null => {
	const leaseMs = controlLeaseMs();

	return leaseMs === undefined || (Number.isInteger(leaseMs) && leaseMs >= 1 && leaseMs <= 5000) ? null : `--control-lease-ms must be an integer from 1 to 5000: ${values["control-lease-ms"]}`;
};

const hostOf = (bridge: string, tokenFile: string) => ({ bridge: { url: bridge, tokenFile: realpathSync(tokenFile) }, liveevalSet: values["liveeval-set"] ?? null });

/** The bridge port of a run with these helper reads on the bridge at `bridge`, which logs each control loss and renewal on stderr. */
const bridgePortFor = (reads: readonly HelperRead[], gridReach: GridReach | undefined, bridge: string, token: string) =>
	programmingBridgePort({
		...helperReadOptions(reads, gridReach),
		baseUrl: bridge,
		token,
		clock: systemClock,
		controlLeaseMs: controlLeaseMs(),
		onControlLost: (session) => console.error(JSON.stringify({ event: "control_lost", session })),
		onRenewal: (renewal) => console.error(JSON.stringify({ event: "control_renewal", ...renewal, loggedAt: systemClock.now() })),
	});

const specOf = (): Result<SandboxSpec, BadSpec> =>
	workspaceUnder(values["workspace-root"] ?? "", values.workspace ?? "").andThen((workspace) =>
		hostPath(values.sdk ?? "").andThen((sdk) =>
			hostPath(values.libraries ?? "").andThen((libraries) =>
				brokerSocketAt(values.socket ?? "").andThen((brokerSocket) =>
					imageRef(values.image ?? "").map((image) => ({ workspace, sdk, libraries, brokerSocket, interactive: false, image, command: rest })),
				),
			),
		),
	);

const runSeccomp = (): number => {
	const text = hardenedText();

	if (text.isErr()) return failed(text.error.message);
	process.stdout.write(text.value);

	return 0;
};

const runSeccompPin = async (tag: string | undefined): Promise<number> => {
	if (tag === undefined) return failed(USAGE);
	const pin = await pinTag(tag);

	if (pin.isErr()) return failed(pin.error.message);
	console.log(JSON.stringify(pin.value, null, 2));

	return 0;
};

const runProgramCommand = async (): Promise<number> => {
	const [verb, program] = rest;
	const { "runs-root": runsRoot, bridge, "token-file": tokenFile } = values;

	if (verb !== "run" || program === undefined || runsRoot === undefined || bridge === undefined || tokenFile === undefined) return failed(USAGE);

	const refusal = leaseRefusal();

	if (refusal !== null) return failed(refusal);
	const image = imageRef(values.image ?? "");

	if (image.isErr()) return failed(`${image.error.message}\n${USAGE}`);
	const token = Result.try(() => readFileSync(tokenFile, "utf8").trim());

	if (token.isErr()) return failed(`cannot read the bridge token file ${tokenFile}`);

	const reads = sightReads(DEFAULT_READS, DEFAULT_SIGHT);

	const port = bridgePortFor(reads, undefined, bridge, token.value);

	const run = values["run-id"] ?? newRunId(new Date(), "program");

	const ran = await runProgram(
		{
			reads,
			runsRoot: realpathSync(runsRoot),
			run,
			program,
			image: image.value,
			port,
			clock: systemClock,
			set: setOf(bridge),
			host: hostOf(bridge, tokenFile),
			controlLeaseMs: controlLeaseMs(),
			aiConfig: values["ai-config"] === undefined ? undefined : JSON.parse(readFileSync(values["ai-config"], "utf8")),
		},
		(kill) => {
			for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, kill);
		},
	);

	if (ran.isErr()) return failed(ran.error.message);
	const { layout, code, infrastructure, failures } = ran.value;

	console.error(`run ${run}: ${layout.dir}; exit ${code}${infrastructure === null ? "" : `; ${JSON.stringify(infrastructure)}`}; trace ${layout.trace}`);

	return reportFailures(failures, code);
};

/** The set the run plays on: `--player`, `--server` and the bridge's client. */
const setOf = (bridge: string) => ({ player: values.player ?? null, server: values.server ?? null, client: bridge });

/** The team of `--team-dir`, with `--player` as this run's player; none without the flag. */
const teamOf = () => {
	const dir = values["team-dir"];

	return dir === undefined ? undefined : teamAt(Result.try(() => realpathSync(dir)).unwrapOr(dir), values.player ?? "");
};

/** A free play spec's time cap when it gives none. */
const AGENT_SECONDS = 600;

/** The workspace a stopped run left: the live one, else the copy in its records. */
const leftWorkspace = (dir: string): string => {
	const layout = runLayout(dirname(dir), basename(dir));

	return existsSync(layout.workspace) ? layout.workspace : layout.savedWorkspace;
};

/** The `--continue` file as the agent takes it (`Continued`). */
const continuedFrom = (file: string): Result<Continued, Error> =>
	Result.try(() => {
		const { from, why, played_s: playedS } = JSON.parse(readFileSync(file, "utf8"));
		const dir = realpathSync(String(from));
		const carry = runLayout(dirname(dir), basename(dir)).carry;

		return {
			why: String(why),
			playedMs: Number(playedS) * 1000,
			workspace: leftWorkspace(dir),
			transcript: existsSync(carry) ? readFileSync(carry, "utf8").trimEnd() : "(none was kept)",
		};
	});

/** What the run spec says of the agent's run, as `runAgent` takes it. */
const specSettings = (spec: LoadedSpec, play: Extract<Play, { kind: "free" }>) => {
	const { agent } = spec;

	return {
		reads: agent.reads,
		gridReach: gridReachOf(agent.height_grid),
		aiConfig: agent.ai_config,
		objective: play.objective,
		milestones: play.milestones,
		model: agent.model,
		seconds: spec.seconds ?? AGENT_SECONDS,
		rateLimitPolicy: { ...RATE_LIMIT_POLICY, maxPauseMs: agent.max_pause_minutes * 60_000 },
		knowledgeSeed: agent.seed_knowledge,
		wikiDirectory: agent.wiki,
		library: agent.library,
		disabled: agent.disabled_tools,
		compaction: agent.compaction,
		spendCapUsd: agent.spend_cap_usd,
		bashWaitMs: agent.bash_wait_ms,
		stateDump: agent.state_dump,
		nudgePacing: agent.nudge_pacing === undefined ? undefined : { after: agent.nudge_pacing.after, waitMs: agent.nudge_pacing.wait_s * 1000 },
		porcelain: agent.porcelain,
		frames: agent.frames,
		frameFormat: { format: agent.frame_format, quality: agent.frame_quality },
		act: agent.act,
		spec: encodeSpec(spec),
	};
};

/** The run `--continue` names; none without the flag. */
const continuedOf = () => (values.continue === undefined ? undefined : continuedFrom(values.continue));

const runAgentCommand = async (): Promise<number> => {
	const { config, "runs-root": runsRoot, bridge, "token-file": tokenFile } = values;

	if (config === undefined || rest.length > 0 || runsRoot === undefined || bridge === undefined || tokenFile === undefined) return failed(USAGE);

	const refusal = leaseRefusal();

	if (refusal !== null) return failed(refusal);
	const loaded = loadSpec(config, values["ai-config"]);

	if (loaded._tag === "Failure") return failed(loaded.failure.message);
	const spec = loaded.success;

	if (spec.play.kind !== "free") return failed(`${config}: the agent plays a free play spec's objective; liveeval run plays a task`);
	const image = imageRef(values.image ?? "");

	if (image.isErr()) return failed(`${image.error.message}\n${USAGE}`);
	const token = Result.try(() => readFileSync(tokenFile, "utf8").trim());

	if (token.isErr()) return failed(`cannot read the bridge token file ${tokenFile}`);
	const settings = specSettings(spec, spec.play);
	const port = bridgePortFor(settings.reads, settings.gridReach, bridge, token.value);

	const team = teamOf();

	if (team?.isErr() === true) return failed(`${team.error.message}\n${USAGE}`);

	const run = values["run-id"] ?? newRunId(new Date(), "agent");
	const continued = continuedOf();

	if (continued?.isErr() === true) return failed(`cannot read the run to continue from ${values.continue}: ${continued.error.message}`);

	const ran = await runAgent(
		{
			...settings,
			runsRoot: realpathSync(runsRoot),
			run,
			image: image.value,
			port,
			clock: systemClock,
			set: setOf(bridge),
			host: hostOf(bridge, tokenFile),
			controlLeaseMs: controlLeaseMs(),
			continued: continued?.unwrap(),
			team: team?.unwrap(),
		},
		({ finish, stop }) => {
			process.on("SIGUSR1", finish);

			for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
		},
	);

	if (ran.isErr()) return failed(ran.error.message);
	console.error(`run ${run}: ${ran.value.layout.dir}; ended: ${ran.value.outcome.ended}; trace ${ran.value.layout.trace}`);

	return reportFailures(ran.value.failures, 0);
};

const runReconcile = async (runDir: string | undefined): Promise<number> => {
	if (runDir === undefined) return failed(USAGE);
	const real = Result.try(() => realpathSync(runDir));

	if (real.isErr()) return failed(`no run directory ${runDir}`);
	const settled = await reconcile(runLayout(dirname(real.value), basename(real.value)));

	if (settled.isErr()) return failed("running" in settled.error ? `the run's runtime is still alive (pid ${settled.error.running}); stop it first` : settled.error.message);
	const { failures, restore, ...done } = settled.value;

	console.log(JSON.stringify(done));

	if (restore !== null) console.error(`liveeval started this run: unless its evaluator restored the arena, run from the repo root: ${restore}`);

	return reportFailures(failures, 0);
};

const runLaunch = async (): Promise<number> => {
	const spec = specOf();

	if (spec.isErr()) return failed(`${spec.error.message}\n${USAGE}`);
	const container = await launch(spec.value, "inherit");

	if (container.isErr()) return failed(container.error.message);

	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void container.value.kill());

	return await container.value.proc.exited;
};

const runLoad = async (tarball: string | undefined): Promise<number> => {
	if (tarball === undefined) return failed(USAGE);
	const loaded = await loadImage(tarball);

	if (loaded.isErr()) return failed(loaded.error.message);
	process.stdout.write(loaded.value);

	return 0;
};

const run = (): Promise<number> | number => {
	switch (command) {
		case "seccomp":
			return runSeccomp();
		case "seccomp-pin":
			return runSeccompPin(rest[0]);
		case "program":
			return runProgramCommand();
		case "agent":
			return runAgentCommand();
		case "reconcile":
			return runReconcile(rest[0]);
		case "launch":
			return runLaunch();
		case "load":
			return runLoad(rest[0]);
		default:
			return failed(USAGE);
	}
};

process.exit(await run());
