import { homedir } from "node:os";
import { join } from "node:path";
import { Console, Effect, FileSystem } from "effect";
import { Command } from "effect/cli";
import { type PlistValue, plist } from "./plist.ts";
import { Sets } from "./site.ts";
import { CHECKOUT, runTool } from "./tool.ts";

const DEFAULT_SET = "lamo";

export interface LaunchAgent {
	readonly path: string;
	readonly logs: string;
	readonly plist: string;
}

/** The LaunchAgent that runs the hidden client of set `name`. Only the client runs from launchd; the server starts on the host run/site.env names. Nothing restarts it here: client-loop owns the restart policy. */
export const clientAgent = (root: string, name: string, player: string, bun: string): LaunchAgent => {
	const label = `dev.lamo.mc${name === DEFAULT_SET ? "" : `.${name}`}`;
	const logs = join(root, "run", name === DEFAULT_SET ? "logs" : `client/${player}/logs`);
	const argv = [...(name === DEFAULT_SET ? [] : ["/usr/bin/nice", "-n", "10"]), bun, join(root, "tools/src/client-loop.ts")];

	const agent = {
		Label: `${label}.client`,
		ProgramArguments: argv,
		WorkingDirectory: root,
		EnvironmentVariables: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: homedir(), LAMO_SET: name },
		LimitLoadToSessionType: "Aqua",
		RunAtLoad: false,
		ProcessType: "Interactive",
		StandardOutPath: join(logs, "client.out"),
		StandardErrorPath: join(logs, "client.out"),
		ExitTimeOut: 60,
	} satisfies { readonly [key: string]: PlistValue };

	return { path: join(root, "run/launchd", `${label}.client.plist`), logs, plist: plist(agent) };
};

/** Writes the selected set's LaunchAgent plist into run/launchd/ and prints its path. */
export const writePlists = (root: string, bun: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sets = yield* Sets;
		const name = yield* sets.selectedName;
		const set = yield* sets.named(name);
		const agent = clientAgent(root, name, set.player, bun);

		yield* fs.makeDirectory(join(root, "run/launchd"), { recursive: true });
		yield* fs.makeDirectory(agent.logs, { recursive: true });
		yield* fs.writeFileString(agent.path, agent.plist);
		yield* fs.chmod(agent.path, 0o644);

		return agent.path;
	});

if (import.meta.main) {
	const command = Command.make("mc-plists", {}, () => Effect.flatMap(writePlists(CHECKOUT, process.execPath), Console.log).pipe(Effect.provide(Sets.layer(CHECKOUT, process.env))));

	runTool(Command.run(command, { version: "0.0.0" }));
}
