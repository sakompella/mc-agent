// bun tools/src/lamo.ts COMMAND [ARG...]: the checkout's host commands. `bun tools/src/lamo.ts --help` lists them.
type Command = { readonly summary: string; readonly run: (args: readonly string[]) => Promise<number> };

const COMMANDS = new Map<string, Command>([
	[
		"verify",
		{
			summary: "[BASE | --staged]  the merge gate over the changes since BASE (default origin/main), or the pre-commit checks over the staged files",
			run: async (args) => (await import("./verify.ts")).verify(args, process.platform),
		},
	],
	[
		"land",
		{
			summary: "[--push] BRANCH [SUMMARY]  gate BRANCH, checked out in its own worktree, and merge it into main from the main checkout",
			run: async (args) => (await import("./land.ts")).land(args),
		},
	],
	[
		"mc",
		{
			summary: "[--set NAME] COMMAND [ARG...]  manage a set's persistent server and client stack",
			run: async (args) => (await import("./mc.ts")).runMc(args),
		},
	],
	[
		"clients",
		{
			summary: "COMMAND [ARG...]  add, sync, list or remove client sets on one server",
			run: async (args) => (await import("./clients.ts")).runClients(args),
		},
	],
]);

const usage = (): string => ["usage: bun tools/src/lamo.ts COMMAND [ARG...]", ...[...COMMANDS].map(([name, command]) => `  ${name} ${command.summary}`)].join("\n");

const [name, ...args] = Bun.argv.slice(2);

if (name === "--help" || name === "-h") {
	console.log(usage());
} else {
	const command = name === undefined ? undefined : COMMANDS.get(name);

	if (command === undefined) {
		console.error(usage());
		process.exitCode = 2;
	} else {
		try {
			process.exitCode = await command.run(args);
		} catch (error) {
			console.error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		}
	}
}
