import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, executable, RECORDING, run, type Environment } from "./fake-host.ts";

export const MC_SH = join(import.meta.dir, "..", "mc.sh");

export const UID = process.getuid?.() ?? 0;

const FAKE_RUN_SH = `${RECORDING}echo "SERVER_DIR=$SERVER_DIR" >> "$CALLS"\necho "running pid 4242"\n`;

const scratch: Array<string> = [];

/** Removes the checkouts made since the last call; each test file runs it after each test. */
/** A new temporary directory, removed by `removeCheckouts`. */
export const scratchDirectory = (): string => {
	const directory = mkdtempSync(join(tmpdir(), "mc-sh-"));

	scratch.push(directory);

	return directory;
};

export const removeCheckouts = (): void => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
};

/** A temporary checkout holding tools/mc.sh, its run/site.env and a fake server/run.sh, a separate server directory, and fake launchctl, curl, ssh and pkill (a real pkill would end the live game). */
export const checkout = (siteEnv: string) => {
	const directory = scratchDirectory();
	const root = join(directory, "checkout");
	const serverDir = join(directory, "elsewhere");
	const calls = join(directory, "calls.log");
	const bin = join(directory, "bin");

	writeFileSync(calls, "");
	mkdirSync(join(root, "tools"), { recursive: true });
	copyFileSync(MC_SH, join(root, "tools", "mc.sh"));
	mkdirSync(join(root, "client"));
	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	mkdirSync(join(root, "run"));
	writeFileSync(join(root, "run", "site.env"), siteEnv.replace("$SERVER_DIR", serverDir));
	executable(join(root, "server", "run.sh"), FAKE_RUN_SH);
	mkdirSync(join(serverDir, "server", "logs"), { recursive: true });
	writeFileSync(join(serverDir, "server", "logs", "console-paper.log"), "[Server thread/INFO]: Done (3.1s)!\n");

	for (const tool of ["launchctl", "curl", "ssh", "pkill"]) executable(join(bin, tool), RECORDING);

	const uname = (system: string): void => executable(join(bin, "uname"), `#!/bin/sh\necho ${system}\n`);

	uname("Darwin");

	const mc = (args: ReadonlyArray<string>, lamoSet?: string) => {
		const env: Environment = { ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory };

		if (lamoSet !== undefined) env["LAMO_SET"] = lamoSet;

		return run(["bash", join(root, "tools", "mc.sh"), ...args], env);
	};

	const recorded = (): ReadonlyArray<string> =>
		readFileSync(calls, "utf8")
			.split("\n")
			.filter((line) => line !== "");

	const starting = (prefixes: ReadonlyArray<string>): ReadonlyArray<string> => recorded().filter((call) => prefixes.some((prefix) => call.startsWith(prefix)));

	return { directory, root, serverDir, calls, bin, uname, mc, recorded, starting };
};

export const LOCAL = "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\n";
