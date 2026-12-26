import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Scope } from "effect";
import { type FakeRcon, fakeRcon } from "../src/testing/fake-rcon.ts";
import { cleanEnvironment, executable, RECORDING, type Environment, type Ran } from "./fake-host.ts";

const REPO = join(import.meta.dir, "..", "..");

export const UID = process.getuid?.() ?? 0;

/** The password of the fake RCON servers, which a checkout keeps in server/.rcon-password, as a server host does. */
const RCON_PASSWORD = "test-rcon";

const FAKE_RUN_SH = `${RECORDING}echo "SERVER_DIR=$SERVER_DIR" >> "$CALLS"\necho "running pid 4242"\n`;

/** The user manager: a unit is enabled when the checkout's enabled-units file lists it. A real systemctl would reach this host's own units. */
const FAKE_SYSTEMCTL = `${RECORDING}case "$2" in is-enabled) grep -qx "$4" "$(dirname "$CALLS")/enabled-units" 2>/dev/null ;; esac\n`;

const scratch: Array<string> = [];

/** What stops the fake servers a test started. */
const stops: Array<() => Promise<void>> = [];

/** A new temporary directory, removed by `removeCheckouts`. */
export const scratchDirectory = (): string => {
	const directory = mkdtempSync(join(tmpdir(), "mc-sh-"));

	scratch.push(directory);

	return directory;
};

/** Removes the checkouts and stops the fake servers made since the last call; each test file runs it after each test. */
export const removeCheckouts = async (): Promise<void> => {
	for (const stop of stops.splice(0)) await stop();

	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
};

/** Runs `command` without blocking this process, so the fake servers of a test can answer it. */
export const spawn = async (command: ReadonlyArray<string>, env: Environment, cwd = process.cwd()): Promise<Ran> => {
	const child = Bun.spawn([...command], { env, cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

	return { code, stdout, stderr };
};

/** The tools of a checkout at `root`: tools/mc.sh, tools/clients.sh and tools/src, with this checkout's dependencies. */
export const withTools = (root: string): void => {
	mkdirSync(join(root, "tools"), { recursive: true });

	for (const script of ["mc.sh", "clients.sh"]) copyFileSync(join(REPO, "tools", script), join(root, "tools", script));

	cpSync(join(REPO, "tools", "src"), join(root, "tools", "src"), { recursive: true });
	symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
	symlinkSync(join(REPO, "tools", "node_modules"), join(root, "tools", "node_modules"));
};

/** An RCON server on 127.0.0.1 that answers each command with `reply`, until the test ends; the checkout at `root` gets its password. */
export const rconServer = async (root: string, reply: (command: string) => string): Promise<FakeRcon> => {
	const scope = await Effect.runPromise(Scope.make());

	stops.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	mkdirSync(join(root, "server"), { recursive: true });
	writeFileSync(join(root, "server", ".rcon-password"), `${RCON_PASSWORD}\n`);

	return Effect.runPromise(
		Scope.provide(
			fakeRcon(RCON_PASSWORD, (command) => ({ text: reply(command) })),
			scope,
		),
	);
};

/** A bridge on 127.0.0.1 (on `port`, or any free one) that answers /health with `body`, and the requests it had. */
export const bridgeServer = (body: string, port = 0) => {
	const requests: Array<{ readonly path: string; readonly authorization: string }> = [];

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port,
		fetch: (request) => {
			requests.push({ path: new URL(request.url).pathname, authorization: request.headers.get("authorization") ?? "" });

			return new Response(body);
		},
	});

	const stop = () => server.stop(true);

	stops.push(stop);

	return { port: server.port ?? 0, requests, stop };
};

/** A temporary checkout holding the tools, its run/site.env and a fake server/run.sh, a separate server directory, and fake launchctl, curl, ssh, pkill and systemctl (a real pkill or systemctl would reach the live game). */
export const checkout = (siteEnv: string) => {
	const directory = scratchDirectory();
	const root = join(directory, "checkout");
	const serverDir = join(directory, "elsewhere");
	const calls = join(directory, "calls.log");
	const bin = join(directory, "bin");

	writeFileSync(calls, "");
	withTools(root);
	mkdirSync(join(root, "client"));
	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	mkdirSync(join(root, "run"));
	writeFileSync(join(root, "run", "site.env"), siteEnv.replace("$SERVER_DIR", serverDir));
	executable(join(root, "server", "run.sh"), FAKE_RUN_SH);
	mkdirSync(join(serverDir, "server", "logs"), { recursive: true });
	writeFileSync(join(serverDir, "server", "logs", "console-paper.log"), "[Server thread/INFO]: Done (3.1s)!\n");

	for (const tool of ["launchctl", "curl", "ssh", "pkill"]) executable(join(bin, tool), RECORDING);

	executable(join(bin, "systemctl"), FAKE_SYSTEMCTL);

	const uname = (system: string): void => executable(join(bin, "uname"), `#!/bin/sh\necho ${system}\n`);

	uname("Darwin");

	const env = (lamoSet?: string): Environment => {
		const variables: Environment = { ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory, LAMO: join(directory, "lamo") };

		if (lamoSet !== undefined) variables["LAMO_SET"] = lamoSet;

		return variables;
	};

	const mc = (args: ReadonlyArray<string>, lamoSet?: string): Promise<Ran> => spawn(["bash", join(root, "tools", "mc.sh"), ...args], env(lamoSet));

	const recorded = (): ReadonlyArray<string> =>
		readFileSync(calls, "utf8")
			.split("\n")
			.filter((line) => line !== "");

	const starting = (prefixes: ReadonlyArray<string>): ReadonlyArray<string> => recorded().filter((call) => prefixes.some((prefix) => call.startsWith(prefix)));

	const enableUnit = (...units: ReadonlyArray<string>): void => writeFileSync(join(directory, "enabled-units"), units.map((unit) => `${unit}\n`).join(""));

	return { directory, root, serverDir, calls, bin, uname, env, mc, recorded, starting, enableUnit };
};

export const LOCAL = "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\n";
