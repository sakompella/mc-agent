import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Result } from "better-result";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { BridgePort } from "../../agent-ts/src/live/bridge-port.ts";
import { type BadSpec, brokerSocketAt, hostPath, imageRef, launch, loadImage, type SandboxSpec, workspaceUnder } from "./launcher.ts";
import { runProgram } from "./program.ts";
import { newRunId } from "./runtime.ts";
import { hardenedText, pinTag } from "./seccomp.ts";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin
  bun src/cli.ts program run --runs-root DIR --image IMAGE --bridge URL --token-file FILE [--run-id ID] [--ai-config FILE] [--player NAME] [--server ADDRESS] PROGRAM.ts
                                   make the run DIR/ID, start the broker on the bridge at URL with the token in FILE,
                                   and run PROGRAM.ts in a sandbox container until it ends; exit with its status
  bun src/cli.ts launch --workspace-root DIR --workspace DIR --docs DIR --sdk DIR --socket PATH --image IMAGE [-- COMMAND...]
                                   run COMMAND in a sandbox container; exit with its status.
                                   DIR for --workspace must be a real directory below --workspace-root: podman
                                   changes the owner of all of it. --docs and --sdk are mounted read-only.
                                   PATH for --socket must be a unix socket, not a symlink to one
  bun src/cli.ts load TARBALL      load the images of a tarball from podman save into the store the launcher runs images from`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		"workspace-root": { type: "string" },
		workspace: { type: "string" },
		docs: { type: "string" },
		sdk: { type: "string" },
		socket: { type: "string" },
		image: { type: "string" },
		"runs-root": { type: "string" },
		bridge: { type: "string" },
		"token-file": { type: "string" },
		"run-id": { type: "string" },
		"ai-config": { type: "string" },
		player: { type: "string" },
		server: { type: "string" },
	},
});

const [command, ...rest] = positionals;

const failed = (message: string): number => {
	console.error(message);

	return 1;
};

const specOf = (): Result<SandboxSpec, BadSpec> =>
	workspaceUnder(values["workspace-root"] ?? "", values.workspace ?? "").andThen((workspace) =>
		hostPath(values.docs ?? "").andThen((docs) =>
			hostPath(values.sdk ?? "").andThen((sdk) =>
				brokerSocketAt(values.socket ?? "").andThen((brokerSocket) => imageRef(values.image ?? "").map((image) => ({ workspace, docs, sdk, brokerSocket, executionToken: null, interactive: false, image, command: rest }))),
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
	const port = new BridgePort({ baseUrl: bridge, token: token.value, clock: systemClock, onControlLost: (session) => console.error(JSON.stringify({ event: "control_lost", session })) });
	const run = values["run-id"] ?? newRunId(new Date(), "program");

	const ran = await runProgram({ runsRoot: realpathSync(runsRoot), run, program, image: image.value, port, clock: systemClock, set: { player: values.player ?? null, server: values.server ?? null, client: bridge }, aiConfig: values["ai-config"] === undefined ? undefined : JSON.parse(readFileSync(values["ai-config"], "utf8")) }, (cancel) => {
		for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, cancel);
	});

	if (ran.isErr()) return failed(ran.error.message);
	const { layout, record } = ran.value;

	for (const [blob, stream] of [[record.stdout, process.stdout], [record.stderr, process.stderr]] as const) if (blob !== null) stream.write(readFileSync(join(layout.blobs, blob.sha256)));
	console.error(`run ${run}: ${layout.dir}; job ${record.job} ${record.state}: ${record.endReason}; trace ${layout.trace}`);

	return record.exit !== null && "code" in record.exit ? record.exit.code : 1;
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
		case "launch":
			return runLaunch();
		case "load":
			return runLoad(rest[0]);
		default:
			return failed(USAGE);
	}
};

process.exit(await run());
