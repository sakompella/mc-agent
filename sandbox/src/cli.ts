import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { Result } from "better-result";
import { openTraceFile, startBroker } from "./broker.ts";
import { type BadSpec, brokerSocketAt, hostPath, imageRef, launch, loadImage, type SandboxSpec, workspaceUnder } from "./launcher.ts";
import { hardenedText, pinTag } from "./seccomp.ts";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin
  bun src/cli.ts broker --workspace DIR --socket PATH --trace FILE [--run-id ID]
                                   serve the broker on a unix socket, appending log requests to FILE, until SIGINT or SIGTERM.
                                   FILE must not be inside DIR, the container's workspace, and must not be a symlink
  bun src/cli.ts launch --workspace-root DIR --workspace DIR --docs DIR --socket PATH --image IMAGE [-- COMMAND...]
                                   run COMMAND in a sandbox container; exit with its status.
                                   DIR for --workspace must be a real directory below --workspace-root: podman
                                   changes the owner of all of it. --docs is mounted read-only.
                                   PATH for --socket must be a unix socket, not a symlink to one
  bun src/cli.ts load TARBALL      load the images of a tarball from podman save into the store the launcher runs images from`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { "workspace-root": { type: "string" }, workspace: { type: "string" }, docs: { type: "string" }, socket: { type: "string" }, image: { type: "string" }, trace: { type: "string" }, "run-id": { type: "string" } },
});

const [command, ...rest] = positionals;

const failed = (message: string): number => {
	console.error(message);

	return 1;
};

const specOf = (): Result<SandboxSpec, BadSpec> =>
	workspaceUnder(values["workspace-root"] ?? "", values.workspace ?? "").andThen((workspace) =>
		hostPath(values.docs ?? "").andThen((docs) =>
			brokerSocketAt(values.socket ?? "").andThen((brokerSocket) => imageRef(values.image ?? "").map((image) => ({ workspace, docs, brokerSocket, image, command: rest }))),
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

const runBroker = async (): Promise<number> => {
	const socketPath = values.socket;
	const tracePath = values.trace;
	const workspace = values.workspace;

	if (socketPath === undefined || tracePath === undefined || workspace === undefined) return failed(USAGE);

	for (const dir of new Set([dirname(socketPath), dirname(tracePath)])) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const trace = openTraceFile(tracePath, workspace, values["run-id"] ?? crypto.randomUUID(), () => new Date());

	if (trace.isErr()) return failed(trace.error.message);
	const broker = startBroker(socketPath, trace.value);

	if (broker.isErr()) {
		trace.value.close();

		return failed(broker.error.message);
	}

	console.log(`listening ${socketPath}`);
	await new Promise<void>((done) => {
		for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => done());
	});
	broker.value.stop();
	trace.value.close();

	return 0;
};

const runLaunch = async (): Promise<number> => {
	const spec = specOf();

	if (spec.isErr()) return failed(`${spec.error.message}\n${USAGE}`);
	const proc = await launch(spec.value, "inherit");

	if (proc.isErr()) return failed(proc.error.message);

	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => proc.value.kill(signal));

	return await proc.value.exited;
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
		case "broker":
			return runBroker();
		case "launch":
			return runLaunch();
		case "load":
			return runLoad(rest[0]);
		default:
			return failed(USAGE);
	}
};

process.exit(await run());
