import { parseArgs } from "node:util";
import { Result } from "better-result";
import { type BadSpec, hostPath, imageRef, launch, type SandboxSpec } from "./launcher.ts";
import { hardenedText, pinTag } from "./seccomp.ts";

const USAGE = `usage:
  bun src/cli.ts seccomp           print the hardened seccomp profile
  bun src/cli.ts seccomp-pin TAG   vendor the profile of a containers/common tag and write the pin
  bun src/cli.ts launch --workspace DIR --socket PATH --image IMAGE [-- COMMAND...]
                                   run COMMAND in a sandbox container; exit with its status`;

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { workspace: { type: "string" }, socket: { type: "string" }, image: { type: "string" } },
});

const [command, ...rest] = positionals;

const failed = (message: string): number => {
	console.error(message);

	return 1;
};

const specOf = (): Result<SandboxSpec, BadSpec> =>
	hostPath(values.workspace ?? "").andThen((workspace) =>
		hostPath(values.socket ?? "").andThen((brokerSocket) => imageRef(values.image ?? "").map((image) => ({ workspace, brokerSocket, image, command: rest }))),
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

const runLaunch = async (): Promise<number> => {
	const spec = specOf();

	if (spec.isErr()) return failed(`${spec.error.message}\n${USAGE}`);
	const proc = await launch(spec.value, "inherit");

	if (proc.isErr()) return failed(proc.error.message);

	for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => proc.value.kill(signal));

	return await proc.value.exited;
};

const run = (): Promise<number> | number => {
	switch (command) {
		case "seccomp":
			return runSeccomp();
		case "seccomp-pin":
			return runSeccompPin(rest[0]);
		case "launch":
			return runLaunch();
		default:
			return failed(USAGE);
	}
};

process.exit(await run());
