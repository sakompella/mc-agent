import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { Effect, FileSystem } from "effect";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { download, readMods, sha512 } from "./client-mods.ts";
import { buildLaunch } from "./make-launch-cmd.ts";
import { Sets } from "./site.ts";
import { CHECKOUT, fail, runTool } from "./tool.ts";

const TOOL = "human-client";

/** Makes `instance` hold Sodium (downloaded and checked when missing) and nothing else, and gives it a first options.txt; options a human changed stay. */
export const prepareHuman = (root: string, instance: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const client = join(root, "client");
		const mods = join(instance, "mods");

		yield* fs.makeDirectory(mods, { recursive: true });

		const sodium = (yield* readMods(client))["sodium"];

		if (sodium === undefined) return yield* fail(TOOL, "mods.json has no sodium");

		const unexpected = (yield* fs.readDirectory(mods)).filter((name) => name !== sodium.file);

		if (unexpected.length > 0) return yield* fail(TOOL, `Human instance must contain only Sodium, found: [${unexpected.map((name) => `'${name}'`).join(", ")}]`);

		const jar = join(mods, sodium.file);

		if (!(yield* fs.exists(jar))) yield* fs.writeFile(jar, yield* download(sodium));

		if (sha512(yield* fs.readFile(jar)) !== sodium.sha512) return yield* fail(TOOL, "Sodium checksum mismatch");

		const options = join(instance, "options.txt");

		if (!(yield* fs.exists(options))) yield* fs.copyFile(join(client, "options.template.txt"), options);
	});

if (import.meta.main) {
	const command = Command.make(
		"human-client",
		{
			server: Flag.String("server").pipe(Flag.withDescription("HOST:PORT")),
			username: Flag.String("username").pipe(Flag.withDefault("human_a")),
			instance: Flag.String("instance").pipe(Flag.withDefault(join(homedir(), "lamo/human-client/instance"))),
		},
		(flags) =>
			Effect.gen(function* () {
				const instance = resolve(flags.instance);

				yield* prepareHuman(CHECKOUT, instance);

				const [program = "", ...args] = yield* buildLaunch(CHECKOUT, instance, { server: flags.server, username: flags.username, gcLog: join(instance, "client-gc.log") });
				const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
				const handle = yield* spawner.spawn(ChildProcess.make(program, args, { cwd: instance, stdin: "inherit", stdout: "inherit", stderr: "inherit" }));

				process.exitCode = yield* handle.exitCode;
			}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.provide(Sets.layer(CHECKOUT, process.env))),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
