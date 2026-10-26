import { helperReadOptions, parseReads } from "./helper-reads.ts";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import { Result } from "better-result";
import { systemClock } from "./bridge/clock.ts";
import { programmingBridgePort } from "./game.ts";
import { RATE_LIMIT_POLICY } from "./models/rate-limit.ts";
import { type BadSpec, brokerSocketAt, hostPath, imageRef, launch, loadImage, type SandboxSpec, workspaceUnder } from "./launcher.ts";
import { DEFAULT_AI_CONFIG, runAgent } from "./agent.ts";
import { TOOL_NAMES, type ToolName } from "./tool-names.ts";
import { runProgram } from "./program.ts";
import { reconcile } from "./reconcile.ts";
import { newRunId, runLayout } from "./runtime.ts";
import type { StepFailure } from "./steps.ts";
import { hardenedText, pinTag } from "./seccomp.ts";
import sandboxImage from "../image.json";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin
  bun src/cli.ts program run --runs-root DIR [--image IMAGE] --bridge URL --token-file FILE [--run-id ID] [--ai-config FILE] [--player NAME] [--server ADDRESS] [--no-auto-respawn] [--liveeval-set NAME] PROGRAM.ts
                                   make the run DIR/ID, start the broker on the bridge at URL with the token in FILE,
                                   and run PROGRAM.ts with bun run in a sandbox container until it ends; exit with its status.
                                   The program takes control itself (mcsdk.core.takeControl()) before it acts.
                                   The broker presses respawn a second after each death unless --no-auto-respawn
  bun src/cli.ts agent --runs-root DIR [--image IMAGE] --bridge URL --token-file FILE [--ai-config FILE] [--model ALIAS] [--seconds N] [--max-pause-minutes M] [--run-id ID] [--player NAME] [--server ADDRESS] [--disable-tool NAME]... [--no-auto-respawn] [--seed-knowledge DIR] [--reads entities,crosshair,heightGrid] [--liveeval-set NAME] OBJECTIVE...
                                   run the programming agent on OBJECTIVE for N seconds of play (default 600), its main loop on the model
                                   ALIAS of FILE (default main; without FILE, main is claude-opus-5-5 on anthropic);
                                   each line on stdin reaches it as a user message. Paused for rate limits for M minutes in all
                                   (default 15), it ends as rate-limited. SIGUSR1 ends the run as finished; after it or the N seconds
                                   the agent has a short post-run turn to file papercuts. SIGINT or SIGTERM stops it at once.
                                   --liveeval-set names the evaluator's set, for reconcile
  bun src/cli.ts reconcile RUN_DIR  settle a run whose runtime died: end its control session if it still holds the bridge, remove its containers,
                                   mark its open bash commands and executions and its running manifest interrupted, and print the arena restore
                                   when liveeval started it (--liveeval-set). Safe to run again. Refuses while the runtime lives
  bun src/cli.ts launch --workspace-root DIR --workspace DIR --docs DIR --sdk DIR --libraries DIR --socket PATH --image IMAGE [-- COMMAND...]
                                   run COMMAND in a sandbox container; exit with its status.
                                   DIR for --workspace must be a real directory below --workspace-root: podman
                                   changes the owner of all of it. --docs, --sdk and --libraries are mounted read-only;
                                   --libraries must hold an empty mcsdk directory for --sdk to mount over.
                                   PATH for --socket must be a unix socket, not a symlink to one
  bun src/cli.ts load TARBALL      load the images of a tarball from podman save into the store the launcher runs images from`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		"workspace-root": { type: "string" },
		workspace: { type: "string" },
		docs: { type: "string" },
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
		model: { type: "string", default: "main" },
		seconds: { type: "string", default: "600" },
		"max-pause-minutes": { type: "string", default: "15" },
		"disable-tool": { type: "string", multiple: true, default: [] },
		"no-auto-respawn": { type: "boolean", default: false },
		"seed-knowledge": { type: "string" },
		reads: { type: "string" },
		"liveeval-set": { type: "string" },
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

const hostOf = (bridge: string, tokenFile: string) => ({ bridge: { url: bridge, tokenFile: realpathSync(tokenFile) }, liveevalSet: values["liveeval-set"] ?? null });

const specOf = (): Result<SandboxSpec, BadSpec> =>
	workspaceUnder(values["workspace-root"] ?? "", values.workspace ?? "").andThen((workspace) =>
		hostPath(values.docs ?? "").andThen((docs) =>
			hostPath(values.sdk ?? "").andThen((sdk) =>
				hostPath(values.libraries ?? "").andThen((libraries) =>
					brokerSocketAt(values.socket ?? "").andThen((brokerSocket) => imageRef(values.image ?? "").map((image) => ({ workspace, docs, sdk, libraries, brokerSocket, interactive: false, image, command: rest }))),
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
	const image = imageRef(values.image ?? "");

	if (image.isErr()) return failed(`${image.error.message}\n${USAGE}`);
	const token = Result.try(() => readFileSync(tokenFile, "utf8").trim());

	if (token.isErr()) return failed(`cannot read the bridge token file ${tokenFile}`);
	const port = programmingBridgePort({ baseUrl: bridge, token: token.value, clock: systemClock, onControlLost: (session) => console.error(JSON.stringify({ event: "control_lost", session })) });
	const run = values["run-id"] ?? newRunId(new Date(), "program");

	const ran = await runProgram({ runsRoot: realpathSync(runsRoot), run, program, image: image.value, port, clock: systemClock, set: { player: values.player ?? null, server: values.server ?? null, client: bridge }, host: hostOf(bridge, tokenFile), autoRespawn: !values["no-auto-respawn"], aiConfig: values["ai-config"] === undefined ? undefined : JSON.parse(readFileSync(values["ai-config"], "utf8")) }, (kill) => {
		for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, kill);
	});

	if (ran.isErr()) return failed(ran.error.message);
	const { layout, code, infrastructure, failures } = ran.value;

	console.error(`run ${run}: ${layout.dir}; exit ${code}${infrastructure === null ? "" : `; ${JSON.stringify(infrastructure)}`}; trace ${layout.trace}`);

	return reportFailures(failures, code);
};

const runAgentCommand = async (): Promise<number> => {
	const reads = parseReads(values.reads);

	if (reads.isErr()) return failed(reads.error.message);
	const objective = rest.join(" ").trim();
	const { "runs-root": runsRoot, bridge, "token-file": tokenFile, "ai-config": aiConfig } = values;
	const seconds = Number(values.seconds);
	const disabled = values["disable-tool"].map((name) => TOOL_NAMES.find((tool) => tool === name));

	if (objective === "" || runsRoot === undefined || bridge === undefined || tokenFile === undefined) return failed(USAGE);

	if (!Number.isFinite(seconds) || seconds <= 0) return failed("--seconds must be a positive number");
	const maxPauseMinutes = Number(values["max-pause-minutes"]);

	if (!Number.isFinite(maxPauseMinutes) || maxPauseMinutes < 0) return failed("--max-pause-minutes must be a number of minutes, 0 or more");

	if (disabled.includes(undefined)) return failed(`--disable-tool takes one of ${TOOL_NAMES.join(", ")}`);
	const image = imageRef(values.image ?? "");

	if (image.isErr()) return failed(`${image.error.message}\n${USAGE}`);
	const token = Result.try(() => readFileSync(tokenFile, "utf8").trim());

	if (token.isErr()) return failed(`cannot read the bridge token file ${tokenFile}`);
	const port = programmingBridgePort({ ...helperReadOptions(reads.value), baseUrl: bridge, token: token.value, clock: systemClock, onControlLost: (session) => console.error(JSON.stringify({ event: "control_lost", session })) });
	const run = values["run-id"] ?? newRunId(new Date(), "agent");
	const set = { player: values.player ?? null, server: values.server ?? null, client: bridge };

	const ran = await runAgent({ reads: reads.value, runsRoot: realpathSync(runsRoot), run, image: image.value, port, clock: systemClock, aiConfig: aiConfig === undefined ? DEFAULT_AI_CONFIG : JSON.parse(readFileSync(aiConfig, "utf8")), objective, model: values.model, seconds, rateLimitPolicy: { ...RATE_LIMIT_POLICY, maxPauseMs: maxPauseMinutes * 60_000 }, autoRespawn: !values["no-auto-respawn"], knowledgeSeed: values["seed-knowledge"], set, host: hostOf(bridge, tokenFile), disabled: disabled.filter((name): name is ToolName => name !== undefined) }, ({ deliver, finish, stop }) => {
		process.on("SIGUSR1", finish);

		for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
		void (async () => {
			for await (const line of console) if (line.trim() !== "") await deliver({ kind: "user", text: line.trim() });
		})();
	});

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
