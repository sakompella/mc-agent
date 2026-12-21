import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { Sets } from "../src/site.ts";
import { cleanEnvironment, executable, run, type Environment } from "./fake-host.ts";

const LINUX = join(import.meta.dir, "..", "..", "client", "linux");

const scratch: Array<string> = [];

const sessions: Array<number> = [];

afterEach(() => {
	for (const session of sessions.splice(0)) run(["pkill", "-KILL", "-s", String(session)], cleanEnvironment());

	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A temporary checkout with a copy of client/linux/run.sh and in_cage.sh. No nix, no cage, no game. */
const checkout = () => {
	const directory = mkdtempSync(join(tmpdir(), "linux-client-"));
	const root = join(directory, "checkout");
	const env: Environment = { ...cleanEnvironment(), LAMO: join(directory, "lamo") };

	scratch.push(directory);
	mkdirSync(join(root, "client", "linux"), { recursive: true });

	for (const script of ["run.sh", "in_cage.sh"]) copyFileSync(join(LINUX, script), join(root, "client", "linux", script));

	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");

	const launcher = (args: ReadonlyArray<string>) => run(["bash", join(root, "client", "linux", "run.sh"), ...args], env);
	const setDir = (name: string): string => join(root, "run", "client", name);

	/** stop, run without blocking this process, so it reaps the sessions' leaders it started as init reaps cage. */
	const stop = async (name: string) => {
		const child = Bun.spawn(["bash", join(root, "client", "linux", "run.sh"), "stop", "--name", name], { env, stdout: "pipe", stderr: "pipe" });

		return { code: await child.exited, stdout: await new Response(child.stdout).text() };
	};

	/** run.sh's own functions, sourced, then `body`: how it reads its options without starting anything. */
	const sourced = (functions: ReadonlyArray<string>, body: string, args: ReadonlyArray<string> = [], extra: Readonly<Record<string, string>> = {}, cwd?: string) => {
		const pattern = functions.map((name) => (name === "die" ? "/^die()/p" : `/^${name}()/,/^}/p`)).join("; ");

		return run(["bash", "-c", `source <(sed -n "${pattern}" ${join(root, "client", "linux", "run.sh")}); ${body}`, "parse", ...args], { ...env, ...extra }, cwd);
	};

	return { directory, root, env, launcher, stop, setDir, sourced };
};

/** A port nothing listens on, so the launcher's check for a second client's bridge passes whatever runs on this host. */
const freePort = (): number => {
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
	const { port } = server;

	server.stop(true);

	return port;
};

const sessionIsEmpty = (session: number): boolean => run(["pgrep", "-s", String(session)], cleanEnvironment()).code !== 0;

/** A session leader with a child, as cage is with the game under it; `inSet`: its environment names the set's directory, as cage's does. */
const startSession = async (host: ReturnType<typeof checkout>, name: string, inSet = true): Promise<Bun.Subprocess> => {
	const setDir = host.setDir(name);

	mkdirSync(setDir, { recursive: true });
	const leader = Bun.spawn(["setsid", "bash", "-c", "sleep 60 & sleep 60"], { env: { ...cleanEnvironment(), XDG_RUNTIME_DIR: inSet ? setDir : "/run/user/other" } });

	sessions.push(leader.pid);
	writeFileSync(join(setDir, "run.pid"), `${leader.pid}\n`);
	await Bun.sleep(200);

	return leader;
};

test("start refuses a bad set and creates nothing", () => {
	const host = checkout();

	const bad: ReadonlyArray<ReadonlyArray<string>> = [
		["--name", "ab", "--world", "w"],
		["--name", "lamo-a", "--world", "w"],
		["--name", "a".repeat(17), "--world", "w"],
		["--port", "80", "--world", "w"],
		["--port", "http", "--world", "w"],
		["--node", "0", "--world", "w"],
		["--node", "127", "--world", "w"],
		["--server", "h:1", "--world", "w"],
		["--server", "host", "--world", "w"],
		[],
		...["0x480", "854x0", "-1x720", "1280X720", "1x2x3", "720", " 854x480"].map((value) => ["--world", "w", "--resolution", value]),
		["--bogus", "x", "--world", "w"],
		["--world"],
	];

	for (const args of bad) {
		expect([args, host.launcher(["start", ...args]).code]).toEqual([args, 2]);
		expect(existsSync(join(host.root, "run"))).toBe(false);
	}
});

test("a set without a name is the player in player_name.txt", async () => {
	const host = checkout();
	const leader = await startSession(host, "lamo");

	expect(host.launcher(["status"]).stdout.trim()).toBe(`running pid ${leader.pid}`);
	expect(host.launcher(["status", "--name", "lamo_a"]).stdout.trim()).toBe("stopped");
});

test("start on a running set succeeds and changes nothing", async () => {
	const host = checkout();
	const leader = await startSession(host, "lamo_a");
	const start = host.launcher(["start", "--name", "lamo_a", "--world", "w"]);

	expect([start.code, start.stdout.trim()]).toEqual([0, `already running (${leader.pid})`]);
	expect(leader.exitCode).toBeNull();
});

test("a second start of the same set is refused while the first one starts", () => {
	const host = checkout();

	mkdirSync(host.setDir("lamo_a"), { recursive: true });
	const start = run(["flock", join(host.setDir("lamo_a"), "start.lock"), "bash", join(host.root, "client", "linux", "run.sh"), "start", "--name", "lamo_a", "--world", "w"], host.env);

	expect(start.code).toBe(2);
	expect(start.stderr).toContain("another start of lamo_a is running");
});

test("health without the tools says to run setup", () => {
	const health = checkout().launcher(["health"]);

	expect(health.code).toBe(2);
	expect(health.stderr).toContain("run: ");
	expect(health.stderr).toContain(" setup");
});

test.skipIf(!existsSync("/dev/dri/renderD128"))("a cage that fails at start keeps its stdout and stderr in the log, after a token and the instance are made with the tools' Bun", () => {
	const host = checkout();
	const tools = join(host.env["LAMO"] ?? "", "gcroots", "lamo-client", "tools", "bin");
	const fakeBin = join(host.root, "bin");
	const instance = join(host.directory, "instance-args");

	executable(join(fakeBin, "nix"), "#!/bin/sh\nexit 0\n");
	executable(join(tools, "portablemc"), "#!/bin/sh\nexit 0\n");
	executable(join(tools, "cage"), "#!/bin/sh\necho Starting cage\necho Cage failed >&2\nexit 1\n");
	symlinkSync(process.execPath, join(tools, "bun"));
	mkdirSync(join(host.root, "tools", "src"), { recursive: true });
	writeFileSync(join(host.root, "tools", "src", "setup-instances.ts"), `await Bun.write(${JSON.stringify(instance)}, Bun.argv.slice(2).join(" "));\n`);
	mkdirSync(join(host.root, "mod", "build", "libs"), { recursive: true });
	writeFileSync(join(host.root, "mod", "build", "libs", "lamo-0.1.0.jar"), "");

	const port = freePort();

	const start = run(["bash", join(host.root, "client", "linux", "run.sh"), "start", "--world", "w", "--port", String(port), "--fps-limit", "60"], {
		...host.env,
		PATH: `${fakeBin}:${process.env["PATH"] ?? ""}`,
	});

	const log = readFileSync(join(host.setDir("lamo"), "cage.log"), "utf8");

	expect(start.code).toBe(1);
	expect(start.stderr).toContain("cage.log");
	expect(existsSync(join(host.setDir("lamo"), "run.pid"))).toBe(false);
	expect(log).toContain("Starting cage");
	expect(log).toContain("Cage failed");
	expect(readFileSync(join(host.root, "run", "bridge-token"), "utf8")).toMatch(/^[A-Za-z0-9_-]{43}\n$/);
	expect(readFileSync(instance, "utf8")).toBe(`--instance sodium-min --dest ${host.setDir("lamo")}/instance --port ${port} --token-file ${host.root}/run/bridge-token --fps-limit 60`);
});

test("cage runs the game at the requested resolution", () => {
	const host = checkout();
	const tools = join(host.root, "fake-tools");
	const calls = join(host.root, "calls");
	const log = join(host.root, "game.log");

	for (const command of ["wlr-randr", "xdotool"]) executable(join(tools, "bin", command), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALLS"\n');
	const done = run(["bash", join(host.root, "client", "linux", "in_cage.sh"), log, "echo", "game started"], { ...host.env, LAMO_TOOLS: tools, LAMO_CLIENT_RESOLUTION: "1920x1080", CALLS: calls });

	expect(done.code).toBe(0);
	expect(readFileSync(calls, "utf8")).toContain("--output HEADLESS-1 --custom-mode 1920x1080");
	expect(readFileSync(log, "utf8").trim()).toBe("game started");
});

test("cage ends when the game exits before its window shows: the focus helper that waits for the window does not keep it", async () => {
	const host = checkout();
	const tools = join(host.root, "fake-tools");
	const helper = join(host.root, "xdotool.pid");

	executable(join(tools, "bin", "wlr-randr"), "#!/bin/sh\n");
	executable(join(tools, "bin", "xdotool"), `#!/bin/sh\necho $$ > '${helper}'\nexec sleep 30\n`);

	const done = run(["bash", join(host.root, "client", "linux", "in_cage.sh"), join(host.root, "game.log"), "sh", "-c", "sleep 0.2; exit 3"], {
		...host.env,
		LAMO_TOOLS: tools,
		LAMO_CLIENT_RESOLUTION: "854x480",
	});

	const pid = Number(readFileSync(helper, "utf8"));

	for (let tries = 0; tries < 40 && run(["kill", "-0", String(pid)], host.env).code === 0; tries += 1) await Bun.sleep(50);

	expect(done.code).toBe(3);
	expect(run(["kill", "-0", String(pid)], host.env).code).not.toBe(0);
});

test("the game is installed and checked in client/main under its lock, so two sets starting at once do not rewrite it under each other", () => {
	const host = checkout();
	const tools = join(host.root, "fake-tools");
	const main = join(host.root, "client", "main");

	executable(join(tools, "bin", "portablemc"), `#!/bin/sh\nflock -n '${main}' true && echo unlocked || echo locked\n`);

	expect(host.sourced(["install_game"], `ROOT=${host.root}; TOOLS=${tools}; install_game`).stdout.trim()).toBe("locked");
});

test("start and run refuse a second client of a set: while processes of the set run that run.pid does not name, or while its bridge port is taken", async () => {
	const host = checkout();
	const tools = join(host.env["LAMO"] ?? "", "gcroots", "lamo-client", "tools", "bin");
	const cageRan = join(host.root, "cage-ran");

	executable(join(tools, "cage"), `#!/bin/sh\ntouch '${cageRan}'\n`);
	await startSession(host, "lamo_a");
	writeFileSync(join(host.setDir("lamo_a"), "run.pid"), "1\n");

	for (const verb of ["start", "run"]) {
		const refused = host.launcher([verb, "--name", "lamo_a", "--world", "w"]);

		expect([verb, refused.code, refused.stderr]).toEqual([verb, 2, expect.stringContaining("already has processes")]);
	}

	const bridge = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });

	try {
		const refused = host.launcher(["run", "--name", "lamo_b", "--port", String(bridge.port), "--world", "w"]);

		expect([refused.code, refused.stderr]).toEqual([2, expect.stringContaining(`bridge port ${bridge.port} is in use`)]);
	} finally {
		bridge.stop(true);
	}

	expect(existsSync(cageRan)).toBe(false);
});

test("run is cage itself: the pid file names the process that runs cage, which joins the set's server as its player", async () => {
	const host = checkout();
	const tools = join(host.env["LAMO"] ?? "", "gcroots", "lamo-client", "tools", "bin");
	const seen = join(host.root, "cage-args");

	mkdirSync(host.setDir("lamo_b"), { recursive: true });
	executable(join(tools, "cage"), `#!/bin/sh\necho "$$ $*" > '${seen}'\nexec sleep 30\n`);

	const supervised = Bun.spawn(["bash", join(host.root, "client", "linux", "run.sh"), "run", "--name", "lamo_b", "--port", String(freePort()), "--server", "100.1.2.3:25566"], {
		env: host.env,
		stdout: "pipe",
		stderr: "pipe",
	});

	try {
		for (let tries = 0; tries < 100 && !existsSync(seen); tries += 1) await Bun.sleep(50);

		const [pid = "", ...args] = readFileSync(seen, "utf8").trim().split(" ");

		expect(Number(pid)).toBe(supervised.pid);
		expect(readFileSync(join(host.setDir("lamo_b"), "run.pid"), "utf8").trim()).toBe(pid);
		expect(args.join(" ")).toContain("-u lamo_b");
		expect(args.join(" ")).toContain("--join-server 100.1.2.3 --join-server-port 25566");
	} finally {
		supervised.kill("SIGKILL");
	}
});

test("a relative token file is made absolute, and the default token is inside the set directory of a symlinked checkout", () => {
	const host = checkout();
	const link = join(host.directory, "link");

	symlinkSync(host.root, link);

	expect(host.sourced(["parse_set"], 'ROOT=/r; parse_set --token-file rel/token; echo "$TOKEN_FILE"', [], {}, "/tmp").stdout.trim()).toBe("/tmp/rel/token");

	const [setDir, tokenFile] = host.sourced(["parse_set"], `ROOT=${link}; parse_set --name lamo_a; echo "$SET_DIR"; echo "$TOKEN_FILE"`).stdout.split(/\s+/);

	expect(tokenFile).toBe(`${setDir}/bridge-token`);
});

const SET_B = "MC_SERVER_HOST=100.1.2.3\nMC_SERVER_PORT=25566\nMC_PLAYER=lamo_b\nMC_CLIENT_PORT=8767\nMC_CLIENT_NODE=129\nMC_CLIENT_TOKEN_FILE=/t/lamo_b.token\n";

/** --set NAME: the set's player, port, node, token file and server from its settings file. */
const withSets = () => {
	const host = checkout();

	mkdirSync(join(host.root, "run", "sets"), { recursive: true });
	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), SET_B);
	writeFileSync(join(host.root, "run", "site.env"), "MC_SERVER_HOST=100.9.9.9\n");

	const parsed = (args: ReadonlyArray<string>, lamoSet?: string) =>
		host.sourced(
			["die", "load_set", "parse_set"],
			`ROOT=${host.root}; parse_set "$@"; echo "$NAME $PORT $NODE $TOKEN_FILE $SERVER $WORLD"; echo "$RESOLUTION" >&2`,
			args,
			lamoSet === undefined ? {} : { LAMO_SET: lamoSet },
		);

	return { ...host, parsed };
};

test("the resolution defaults to 854x480, a set may set it, and the flag overrides the set wherever it stands", () => {
	const host = withSets();

	expect(host.parsed([]).stderr.trim()).toBe("854x480");

	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), `${SET_B}MC_CLIENT_RESOLUTION=1280x720\n`);

	expect(host.parsed(["--set", "lamo_b"]).stderr.trim()).toBe("1280x720");

	for (const args of [
		["--set", "lamo_b", "--resolution", "1920x1080"],
		["--resolution", "1920x1080", "--set", "lamo_b"],
	]) {
		const parsed = host.parsed(args);

		expect([parsed.code, parsed.stderr.trim()]).toEqual([0, "1920x1080"]);
	}
});

test("FPS cap precedence is CLI, environment, set file, then on-demand default", () => {
	const host = withSets();

	const parsed = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
		host.sourced(["die", "load_set", "parse_set"], `ROOT=${host.root}; parse_set "$@"; echo "$FPS_LIMIT"`, args, extra);

	expect(parsed([]).stdout.trim()).toBe("");
	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), `${SET_B}MC_CLIENT_FPS=30\n`);
	expect(parsed(["--set", "lamo_b"]).stdout.trim()).toBe("30");
	expect(parsed(["--set", "lamo_b"], { MC_CLIENT_FPS: "60" }).stdout.trim()).toBe("60");
	expect(parsed(["--set", "lamo_b", "--fps-limit", "90"], { MC_CLIENT_FPS: "60" }).stdout.trim()).toBe("90");
	expect(parsed(["--fps-limit", "90", "--set", "lamo_b"]).stdout.trim()).toBe("90");
	expect(parsed([], { MC_CLIENT_FPS: "60" }).stdout.trim()).toBe("60");

	for (const value of ["0", "9", "251", "260", "60.5", "060", "abc"]) expect(parsed(["--fps-limit", value]).code).toBe(2);
});

test("fast ticks are off unless the set's MC_CLIENT_FAST_TICKS or --fast-ticks turns them on, and the flag wins", () => {
	const host = withSets();

	const parsed = (args: ReadonlyArray<string>) => host.sourced(["die", "load_set", "parse_set"], `ROOT=${host.root}; parse_set "$@"; echo "$FAST_TICKS"`, args, {});

	expect(parsed([]).stdout.trim()).toBe("false");
	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), `${SET_B}MC_CLIENT_FAST_TICKS=true\n`);
	expect(parsed(["--set", "lamo_b"]).stdout.trim()).toBe("true");
	expect(parsed(["--set", "lamo_b", "--fast-ticks", "false"]).stdout.trim()).toBe("false");
	expect(parsed(["--fast-ticks", "yes"]).code).toBe(2);
});

test("a set gives its player, port, node, token and server, from --set or LAMO_SET, and --set wins", () => {
	const host = withSets();
	const setB = ["lamo_b", "8767", "129", "/t/lamo_b.token", "100.1.2.3:25566"];

	expect(host.parsed(["--set", "lamo_b"]).stdout.split(/\s+/).filter(Boolean)).toEqual(setB);
	expect(host.parsed([], "lamo_b").stdout.split(/\s+/).filter(Boolean)).toEqual(setB);
	expect(host.parsed(["--set", "lamo"], "lamo_b").stdout.split(/\s+/).slice(0, 3)).toEqual(["lamo", "8766", "128"]);
});

test("options override the set wherever they stand, and a world replaces its server", () => {
	const host = withSets();

	for (const args of [
		["--set", "lamo_b", "--port", "9000", "--world", "w"],
		["--port", "9000", "--world", "w", "--set", "lamo_b"],
	]) {
		expect(host.parsed(args).stdout.split(/\s+/).filter(Boolean).slice(1)).toEqual(["9000", "129", "/t/lamo_b.token", "w"]);
	}
});

test("the default set is run/site.env with the launcher's defaults", () => {
	const host = withSets();

	expect(host.parsed(["--set", "lamo"]).stdout.split(/\s+/).filter(Boolean)).toEqual(["lamo", "8766", "128", join(host.root, "run", "bridge-token"), "100.9.9.9:25565"]);
});

test("the launcher and the TypeScript tools take the default set's token from the same file", async () => {
	const host = withSets();

	for (const settings of ["MC_SERVER_HOST=100.9.9.9\n", `MC_CLIENT_TOKEN_FILE=${host.root}/elsewhere\n`]) {
		writeFileSync(join(host.root, "run", "site.env"), settings);
		const launcher = host.parsed(["--set", "lamo"]).stdout.split(/\s+/)[3];
		const set = await Effect.flatMap(Sets, (sets) => sets.selected).pipe(Effect.provide(Sets.layer(host.root, {})), Effect.provide(BunServices.layer), Effect.runPromise);

		expect(launcher).toBe(set.bridgeTokenFile);
	}
});

test("a set without a file, or with a path for a name, is refused", () => {
	const host = withSets();

	for (const name of ["lamo_c", "../sets/lamo_b"]) expect(host.launcher(["status", "--set", name]).code).toBe(2);
});

test("status of a set follows its player's directory", async () => {
	const host = withSets();
	const leader = await startSession(host, "lamo_b");

	expect(host.launcher(["status", "--set", "lamo_b"]).stdout.trim()).toBe(`running pid ${leader.pid}`);
	expect(host.launcher(["status"]).stdout.trim()).toBe("stopped");
});

test("stop ends the whole session and removes the pid file, and status follows", async () => {
	const host = checkout();
	const leader = await startSession(host, "lamo_a");

	expect(host.launcher(["status", "--name", "lamo_a"]).stdout.trim()).toBe(`running pid ${leader.pid}`);

	const stop = await host.stop("lamo_a");

	expect([stop.code, stop.stdout.trim()]).toEqual([0, "stopped"]);
	expect(sessionIsEmpty(leader.pid)).toBe(true);
	expect(existsSync(join(host.setDir("lamo_a"), "run.pid"))).toBe(false);
	expect(host.launcher(["status", "--name", "lamo_a"]).code).toBe(1);
});

test("stop ends every process of the set, also those of a session that run.pid no longer names", async () => {
	const host = checkout();
	const first = await startSession(host, "lamo_a");
	const second = await startSession(host, "lamo_a");

	expect((await host.stop("lamo_a")).stdout.trim()).toBe("stopped");
	expect([sessionIsEmpty(first.pid), sessionIsEmpty(second.pid)]).toEqual([true, true]);
});

test("stop leaves other sets running", async () => {
	const host = checkout();

	await startSession(host, "lamo_a");
	const other = await startSession(host, "lamo_b");

	await host.stop("lamo_a");

	expect(other.exitCode).toBeNull();
	expect(sessionIsEmpty(other.pid)).toBe(false);
});

test("with a stale pid file, stop, status and start leave the unrelated session alone", async () => {
	const host = checkout();
	const stranger = await startSession(host, "lamo_a", false);

	expect(host.launcher(["status", "--name", "lamo_a"]).stdout.trim()).toBe("stopped");
	expect(host.launcher(["start", "--name", "lamo_a", "--world", "w"]).stdout).not.toContain("already running");

	writeFileSync(join(host.setDir("lamo_a"), "run.pid"), `${stranger.pid}\n`);
	const stop = host.launcher(["stop", "--name", "lamo_a"]);

	expect([stop.code, stop.stdout.trim()]).toEqual([0, "not running"]);
	expect(stranger.exitCode).toBeNull();
	expect(sessionIsEmpty(stranger.pid)).toBe(false);
	expect(existsSync(join(host.setDir("lamo_a"), "run.pid"))).toBe(false);
});

test("stop ends the members left after cage died", async () => {
	const host = checkout();
	const leader = await startSession(host, "lamo_a");

	leader.kill("SIGKILL");
	await leader.exited;
	await Bun.sleep(200);

	expect(sessionIsEmpty(leader.pid)).toBe(false);
	expect(host.launcher(["status", "--name", "lamo_a"]).stdout).toContain("still has processes");
	expect(host.launcher(["start", "--name", "lamo_a", "--world", "w"]).code).toBe(2);

	const stop = await host.stop("lamo_a");

	expect([stop.code, stop.stdout.trim()]).toEqual([0, "stopped"]);
	expect(sessionIsEmpty(leader.pid)).toBe(true);
});

test("status and stop of a set that never started print no errors", () => {
	const host = checkout();
	const status = host.launcher(["status", "--name", "lamo_a"]);
	const stop = host.launcher(["stop", "--name", "lamo_a"]);

	expect([status.code, status.stdout.trim(), status.stderr]).toEqual([1, "stopped", ""]);
	expect([stop.code, stop.stdout.trim(), stop.stderr]).toEqual([0, "not running", ""]);
});
