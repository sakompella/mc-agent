import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, executable, run, type Environment } from "./fake-host.ts";

const REPO = join(import.meta.dir, "..", "..");

const RUN_SH = join(REPO, "server", "run.sh");

const SITE = { MC_SERVER_HOST: "127.0.0.1", MC_SERVER_PORT: "25566", MC_RCON_PORT: "25576", MC_RCON_PASSWORD: "s3cret-for-tests" };

const pinned = (name: string): string => new RegExp(`^${name}=(\\S+)`, "m").exec(readFileSync(RUN_SH, "utf8"))?.[1] ?? "";

const [PAPER_SHA256, COREPROTECT_SHA256, BLUEMAP_SHA256] = [pinned("PAPER_SHA256"), pinned("COREPROTECT_SHA256"), pinned("BLUEMAP_SHA256")];

const siteEnv = (values: Readonly<Record<string, string>>): string =>
	Object.entries(values)
		.map(([key, value]) => `${key}=${value}\n`)
		.join("");

const modeOf = (path: string): number => statSync(path).mode & 0o777;

const scratch: Array<string> = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const temporary = (): string => {
	const directory = mkdtempSync(join(tmpdir(), "server-run-sh-"));

	scratch.push(directory);

	return directory;
};

/** Fake sha256 tools that answer each pinned jar's hash, or `jar` for the Paper jar. */
const fakeSha = (bin: string, hashes: { readonly paper: string; readonly coreprotect: string; readonly bluemap: string }): void => {
	for (const tool of ["sha256sum", "shasum"]) {
		executable(
			join(bin, tool),
			`#!/bin/sh\necho "${tool}" >> "$CALLS"\ncase "$*" in *CoreProtect*) echo "${hashes.coreprotect}  $*" ;; *bluemap*) echo "${hashes.bluemap}  $*" ;; *) echo "${hashes.paper}  $*" ;; esac\n`,
		);
	}
};

const PINNED = { paper: PAPER_SHA256, coreprotect: COREPROTECT_SHA256, bluemap: BLUEMAP_SHA256 };

/** server/run.sh on a stand-in for each OS, with a fake curl that writes a jar, and a fake nix whose `build --out-link LINK` links LINK/bin to a directory holding this Bun. */
const host = () => {
	const directory = temporary();
	const [bin, tools, calls, server] = [join(directory, "bin"), join(directory, "tools"), join(directory, "calls.log"), join(directory, "server")];

	writeFileSync(calls, "");
	mkdirSync(tools);
	symlinkSync(process.execPath, join(tools, "bun"));
	executable(join(bin, "curl"), '#!/bin/sh\necho "curl $*" >> "$CALLS"\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo jar > "$2"; shift; done\n');
	executable(join(bin, "nix"), `#!/bin/sh\necho "nix $*" >> "$CALLS"\nwhile [ $# -gt 0 ]; do [ "$1" = --out-link ] && link=$2; shift; done\nmkdir -p "$link" && ln -sfn '${tools}' "$link/bin"\n`);

	const os = (system: string, hashes = PINNED): void => {
		executable(join(bin, "uname"), `#!/bin/sh\necho ${system}\n`);
		fakeSha(bin, hashes);
	};

	const env = (extra: Readonly<Record<string, string>> = {}): Environment => ({
		...cleanEnvironment(),
		...SITE,
		PATH: `${bin}:${process.env["PATH"] ?? ""}`,
		CALLS: calls,
		SERVER_DIR: server,
		...extra,
	});

	const runSh = (args: ReadonlyArray<string>, extra?: Readonly<Record<string, string>>) => run(["bash", RUN_SH, ...args], env(extra));
	const called = (): string => readFileSync(calls, "utf8");

	return { directory, bin, tools, server, os, env, runSh, called };
};

test("on Linux, setup checks the jars with sha256sum and renders server.properties with the pinned nixpkgs' Bun", () => {
	const linux = host();

	linux.os("Linux");
	const setup = linux.runSh(["setup"]);

	expect(setup.code).toBe(0);
	expect(
		new Set(
			linux
				.called()
				.split(/\s+/)
				.filter((word) => word.startsWith("sha")),
		),
	).toEqual(new Set(["sha256sum"]));
	expect(existsSync(join(linux.server, "paper-1.21.11-132.jar"))).toBe(true);
	expect(existsSync(join(linux.server, "plugins", "CoreProtect-CE-24.1.jar"))).toBe(true);
	expect(readFileSync(join(linux.server, "server.properties"), "utf8")).toContain("level-seed=424242");
	expect(linux.called()).toContain(`build --out-link .nix/bun ${pinned("NIXPKGS")}#bun`);
	expect(statSync(join(linux.server, ".nix", "bun")).isDirectory()).toBe(true);
});

test("on Linux without nix, setup renders with the bun on PATH", () => {
	const linux = host();
	const system = join(linux.directory, "system");

	linux.os("Linux");
	rmSync(join(linux.bin, "nix"));
	mkdirSync(system);

	for (const tool of ["dirname", "mkdir", "cut", "rm", "mv"]) symlinkSync(Bun.which(tool) ?? tool, join(system, tool));
	symlinkSync(process.execPath, join(system, "bun"));

	const setup = run([Bun.which("bash") ?? "bash", RUN_SH, "setup"], linux.env({ PATH: `${linux.bin}:${system}` }));

	expect(setup.code).toBe(0);
	expect(readFileSync(join(linux.server, "server.properties"), "utf8")).toContain("level-seed=424242");
	expect(linux.called()).not.toContain("nix");
});

test("on a Mac, setup checks the jars with shasum", () => {
	const mac = host();

	mac.os("Darwin");

	expect(mac.runSh(["setup"]).code).toBe(0);
	expect(
		new Set(
			mac
				.called()
				.split(/\s+/)
				.filter((word) => word.startsWith("sha")),
		),
	).toEqual(new Set(["shasum"]));
});

test("a Paper jar with the wrong hash is refused and removed", () => {
	const linux = host();

	linux.os("Linux", { paper: "0".repeat(64), coreprotect: "0".repeat(64), bluemap: "0".repeat(64) });

	expect(linux.runSh(["setup"]).code).toBe(3);
	expect(readdirSync(linux.server).filter((name) => name.endsWith(".jar"))).toEqual([]);
});

test("a plugin download with the wrong hash is refused and the installed jar stays", () => {
	for (const [jar, hashes, message] of [
		["CoreProtect-CE-24.1.jar", { ...PINNED, coreprotect: "bad" }, "CoreProtect sha256 mismatch"],
		["bluemap-5.16-paper.jar", { ...PINNED, bluemap: "bad" }, "bluemap sha256 mismatch"],
	] as const) {
		const linux = host();

		linux.os("Linux");

		expect(linux.runSh(["setup"]).code).toBe(0);

		const installed = join(linux.server, "plugins", jar);

		writeFileSync(installed, "previous");
		fakeSha(linux.bin, hashes);
		const setup = linux.runSh(["setup"]);

		expect([setup.code, setup.stderr.includes(message)]).toEqual([3, true]);
		expect(readFileSync(installed, "utf8")).toBe("previous");
		expect(existsSync(`${installed}.new`)).toBe(false);
	}
});

test("setup twice downloads each jar once", () => {
	const linux = host();

	linux.os("Linux");
	linux.runSh(["setup"]);
	linux.runSh(["setup"]);

	expect(
		linux
			.called()
			.split("\n")
			.filter((line) => line.startsWith("curl")).length,
	).toBe(3);
});

/** server/run.sh start with a fake java that records its arguments and sleeps, so no Minecraft server runs; the pid file's process is killed after each test. */
const starting = () => {
	const linux = host();
	const javaArgs = join(linux.directory, "java-args");
	const jdk = join(linux.directory, "jdk");

	linux.os("Linux");
	executable(join(jdk, "bin", "java"), `#!/bin/sh\nprintf "%s\\n" "$@" > '${javaArgs}'\nexec sleep 300\n`);

	const stop = (): void => {
		const pidFile = join(linux.server, "run.pid");

		if (existsSync(pidFile)) {
			try {
				process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
			} catch {
				// already gone
			}
		}
	};

	/** run.sh start as the last command of a caller in its own session; `afterExit` gets the caller's process group. */
	const start = async (options: { readonly fresh?: boolean; readonly javaHome?: boolean; readonly afterExit?: (group: number) => void } = {}) => {
		const env = linux.env(options.javaHome === false ? {} : { JAVA_HOME: jdk });
		const caller = Bun.spawn(["setsid", "bash", RUN_SH, "start", ...(options.fresh === true ? ["--fresh"] : [])], { env, stdout: "pipe", stderr: "pipe" });
		const [code, stdout, stderr] = [await caller.exited, await new Response(caller.stdout).text(), await new Response(caller.stderr).text()];

		options.afterExit?.(caller.pid);

		return { code, stdout, stderr };
	};

	const javaRan = async (): Promise<ReadonlyArray<string>> => {
		for (let tries = 0; tries < 100 && !existsSync(javaArgs); tries += 1) await Bun.sleep(50);

		return readFileSync(javaArgs, "utf8").split("\n");
	};

	return { ...linux, jdk, start, stop, javaRan };
};

test("a map reset archives CoreProtect's database and its sidecars, and a restart keeps them", async () => {
	for (const [fresh, world] of [
		[false, true],
		[true, true],
		[false, false],
	] as const) {
		const server = starting();
		const coreprotect = join(server.server, "plugins", "CoreProtect");
		const files = ["database.db", "database.db-wal", "database.db-shm"];

		mkdirSync(coreprotect, { recursive: true });

		for (const name of files) writeFileSync(join(coreprotect, name), name);

		if (world) {
			mkdirSync(join(server.server, "world"));
			writeFileSync(join(server.server, "world", "level.dat"), "");
		}

		try {
			expect((await server.start({ fresh })).code).toBe(0);

			const reset = fresh || !world;
			const archived = existsSync(join(coreprotect, "archive")) ? readdirSync(join(coreprotect, "archive")) : [];
			const kept = reset ? join(coreprotect, "archive", archived[0] ?? "") : coreprotect;

			expect(archived.length).toBe(reset ? 1 : 0);
			expect(files.map((name) => readFileSync(join(kept, name), "utf8"))).toEqual(files);
			expect(existsSync(join(coreprotect, "database.db"))).toBe(!reset);
		} finally {
			server.stop();
		}
	}
}, 60_000);

test("java runs without JLine, so end of file on stdin does not loop the prompt", async () => {
	const server = starting();

	try {
		expect((await server.start()).code).toBe(0);

		const args = await server.javaRan();

		expect(args).toContain("-Dterminal.jline=false");
		expect(args[args.indexOf("-jar") + 1]).toBe("paper-1.21.11-132.jar");
	} finally {
		server.stop();
	}
});

test("the server survives its caller killing the caller's process group right after start", async () => {
	const server = starting();

	try {
		const killGroup = (group: number): void => {
			try {
				process.kill(-group, "SIGKILL");
			} catch {
				// the group is empty once the server has detached
			}
		};

		expect((await server.start({ afterExit: killGroup })).code).toBe(0);
		await server.javaRan();

		expect(() => process.kill(Number(readFileSync(join(server.server, "run.pid"), "utf8")), 0)).not.toThrow();
	} finally {
		server.stop();
	}
});

test("without JAVA_HOME, Linux runs java from the pinned nixpkgs", async () => {
	const server = starting();

	symlinkSync(join(server.jdk, "bin", "java"), join(server.tools, "java"));

	try {
		expect((await server.start({ javaHome: false })).code).toBe(0);
		await server.javaRan();

		expect(server.called()).toContain("build --out-link .nix/jdk21_headless");
	} finally {
		server.stop();
	}
});

test("a server that dies at launch fails start, leaves no pid file and keeps its output in the console log", async () => {
	const server = starting();

	executable(join(server.jdk, "bin", "java"), "#!/bin/sh\necho Starting JVM\necho Unrecognized option >&2\nexit 1\n");
	const start = await server.start();
	const console = readFileSync(join(server.server, "logs", "console-paper.log"), "utf8");

	expect([start.code, start.stderr.includes("console-paper.log")]).toEqual([1, true]);
	expect(existsSync(join(server.server, "run.pid"))).toBe(false);
	expect(console).toContain("Starting JVM");
	expect(console).toContain("Unrecognized option");
});

test("run is the server itself: the pid file names the process that runs java, and the console log is its output", async () => {
	const server = starting();
	const supervised = Bun.spawn(["bash", RUN_SH, "run"], { env: server.env({ JAVA_HOME: server.jdk }), stdout: "pipe", stderr: "pipe" });

	try {
		const args = await server.javaRan();

		expect(args).toContain("-Dterminal.jline=false");
		expect(args[args.indexOf("-jar") + 1]).toBe("paper-1.21.11-132.jar");
		expect(Number(readFileSync(join(server.server, "run.pid"), "utf8"))).toBe(supervised.pid);
		expect(supervised.killed).toBe(false);
	} finally {
		supervised.kill("SIGKILL");
	}
});

test("bun-path is the Bun of the pinned nixpkgs, which mc.sh uses when Bun is not on PATH", () => {
	const linux = host();

	linux.os("Linux");

	expect(linux.runSh(["bun-path"]).stdout).toBe(`${linux.server}/.nix/bun/bin/bun\n`);
});

test("java-home is JAVA_HOME when set, and else the JDK of the pinned nixpkgs", () => {
	const linux = host();

	linux.os("Linux");

	expect(linux.runSh(["java-home"], { JAVA_HOME: "/some/jdk" }).stdout).toBe("/some/jdk\n");
	expect(linux.runSh(["java-home"]).stdout).toBe(`${linux.server}/.nix/jdk21_headless\n`);
	expect(linux.called()).toContain(`build --out-link .nix/jdk21_headless ${pinned("NIXPKGS")}#jdk21_headless`);
});

test("stop sends SIGTERM to the pid in the server directory and waits for it", async () => {
	const server = temporary();
	const script = `trap "touch ${server}/got-sigterm; exit 0" TERM; touch ${server}/ready; while :; do sleep 0.1; done`;

	run(["sh", "-c", `(sh -c '${script}' </dev/null >/dev/null 2>&1 & echo $! > ${server}/run.pid)`], cleanEnvironment());

	for (let tries = 0; tries < 100 && !existsSync(join(server, "ready")); tries += 1) await Bun.sleep(50);
	const stop = run(["bash", RUN_SH, "stop"], { ...cleanEnvironment(), SERVER_DIR: server });

	expect(stop.code).toBe(0);
	expect(existsSync(join(server, "got-sigterm"))).toBe(true);
	expect(existsSync(join(server, "run.pid"))).toBe(false);
});

/**
 * tools/mc.sh sync-server in a temporary git checkout: the tracked server/, mc.sh and tools/src/ with this checkout's dependencies, a fake gradlew and curl,
 * and a fake ssh that runs its command in a stand-in server home that has neither the checkout nor its dependencies.
 */
const syncing = () => {
	const directory = temporary();
	const [root, home, bin, calls, tools] = [join(directory, "checkout"), join(directory, "serverhome"), join(directory, "bin"), join(directory, "calls.log"), join(directory, "tools")];
	const tracked = run(["git", "ls-files", "-z", "server", "tools/src", "tools/mc.sh"], cleanEnvironment(), REPO).stdout.split("\0");

	writeFileSync(calls, "");
	mkdirSync(home);

	for (const name of tracked.filter((each) => each !== "")) {
		mkdirSync(join(root, name, ".."), { recursive: true });
		cpSync(join(REPO, name), join(root, name));
	}

	symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
	symlinkSync(join(REPO, "tools", "node_modules"), join(root, "tools", "node_modules"));
	mkdirSync(join(root, "client"));
	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	executable(
		join(root, "server-plugin", "lamo-telemetry", "gradlew"),
		'#!/bin/sh\necho "gradlew JAVA_HOME=$JAVA_HOME" >> "$CALLS"\nmkdir -p build/libs && echo plugin-jar > build/libs/lamo-telemetry.jar\n',
	);
	run(["sh", "-c", "git init -q && git add -A"], cleanEnvironment(), root);
	executable(join(bin, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && echo jar > "$2"; shift; done\n');

	for (const tool of ["sha256sum", "shasum"]) {
		executable(
			join(bin, tool),
			`#!/bin/sh\ncase "$*" in *paper-1.21.11*) echo "${PAPER_SHA256}  $*" ;; *CoreProtect*) echo "${COREPROTECT_SHA256}  $*" ;; *bluemap*) echo "${BLUEMAP_SHA256}  $*" ;; *) exec ${Bun.which(tool) ?? "false"} "$@" ;; esac\n`,
		);
	}

	mkdirSync(tools);
	symlinkSync(process.execPath, join(tools, "bun"));
	executable(join(bin, "nix"), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = --out-link ] && link=$2; shift; done\nmkdir -p "$link" && ln -sfn '${tools}' "$link/bin"\n`);
	executable(join(bin, "ssh"), `#!/bin/sh\necho "ssh $*" >> "$CALLS"\nshift\ncd '${home}' && exec bash -c "$*"\n`);

	const env = (): Environment => ({ ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory });

	const mc = (args: ReadonlyArray<string>, settings: string) => {
		mkdirSync(join(root, "run"), { recursive: true });
		writeFileSync(join(root, "run", "site.env"), settings);

		return run(["bash", join(root, "tools", "mc.sh"), ...args], env());
	};

	return { directory, root, home, calls, env, mc };
};

const localSettings = (serverDir: string): string => `${siteEnv(SITE)}MC_SERVER_DIR=${serverDir}\n`;

const OVER_SSH = `${siteEnv(SITE)}MC_SERVER_SSH="ssh user@host"\nMC_SERVER_DIR=mc-server\n`;

test("sync-server on this host builds the given directory, or by default the server directory of MC_SERVER_DIR", () => {
	const checkout = syncing();
	const target = join(checkout.directory, "scratch dir", "server");
	const sync = checkout.mc(["sync-server", target], localSettings(checkout.root));

	expect(sync.code).toBe(0);
	expect(readFileSync(join(target, "plugins", "lamo-telemetry.jar"), "utf8")).toBe("plugin-jar\n");
	expect(readFileSync(join(target, "plugins", "LamoTelemetry", "player_name.txt"), "utf8")).toBe("lamo\n");
	expect(readFileSync(join(target, "server.properties"), "utf8")).toContain("rcon.port=25576");
	expect(existsSync(join(checkout.root, "server", "server.properties"))).toBe(false);

	const elsewhere = join(checkout.directory, "elsewhere");

	expect(checkout.mc(["sync-server"], localSettings(elsewhere)).code).toBe(0);
	expect(existsSync(join(elsewhere, "server", "server.properties"))).toBe(true);
}, 60_000);

test("sync-server builds the plugin on the server's own JDK, so a shell without JAVA_HOME needs none, and keeps a JAVA_HOME it is given", () => {
	const checkout = syncing();
	const target = join(checkout.directory, "server");
	const withoutJavaHome = { ...checkout.env() };

	delete withoutJavaHome["JAVA_HOME"];

	const mc = (extra: Environment) => run(["bash", join(checkout.root, "tools", "mc.sh"), "sync-server", target], { ...withoutJavaHome, ...extra });

	checkout.mc(["status"], localSettings(checkout.root));

	expect(mc({}).code).toBe(0);
	expect(mc({ JAVA_HOME: "/given/jdk" }).code).toBe(0);
	expect(
		readFileSync(checkout.calls, "utf8")
			.split("\n")
			.filter((call) => call.startsWith("gradlew")),
	).toEqual([`gradlew JAVA_HOME=${checkout.root}/server/.nix/jdk21_headless`, "gradlew JAVA_HOME=/given/jdk"]);
}, 60_000);

test("run.sh setup takes the ports and the password from the environment over run/site.env", () => {
	const checkout = syncing();
	const second = join(checkout.directory, "second");

	mkdirSync(join(checkout.root, "run"));
	writeFileSync(join(checkout.root, "run", "site.env"), siteEnv(SITE));

	const setup = run(["bash", join(checkout.root, "server", "run.sh"), "setup"], {
		...checkout.env(),
		MC_SERVER_PORT: "25666",
		MC_RCON_PORT: "25676",
		MC_RCON_PASSWORD: "other-secret",
		SERVER_DIR: second,
	});

	const written = readFileSync(join(second, "server.properties"), "utf8");

	expect(setup.code).toBe(0);

	for (const line of ["server-port=25666", "rcon.port=25676", "rcon.password=other-secret", `server-ip=${SITE.MC_SERVER_HOST}`]) expect(written).toContain(line);
}, 60_000);

test("over ssh, sync-server refuses a directory the server does not run in", () => {
	const checkout = syncing();
	const sync = checkout.mc(["sync-server", "/tmp/elsewhere"], OVER_SSH);

	expect(sync.code).toBe(2);
	expect(sync.stderr).toContain("over ssh the server directory is mc-server/server");
	expect(readFileSync(checkout.calls, "utf8")).toBe("");
});

test("over ssh, sync-server copies server/ and the setup bundle, and setup runs there with Bun alone", () => {
	const checkout = syncing();
	const sync = checkout.mc(["sync-server"], OVER_SSH);
	const server = join(checkout.home, "mc-server");

	expect(sync.code).toBe(0);
	expect(modeOf(join(server, "server", "run.sh")) & 0o100).toBe(0o100);
	expect(readdirSync(server).toSorted()).toEqual(["run", "server", "tools"]);
	expect(readdirSync(join(server, "tools", "src"))).toEqual(["setup-server.js"]);
	expect(existsSync(join(server, "server", "plugins", "CoreProtect-CE-24.1.jar"))).toBe(true);
	expect(modeOf(join(server, "run", "site.env"))).toBe(0o600);
	expect(new Set([...readFileSync(join(server, "run", "site.env"), "utf8").matchAll(/^(\w+)=/gm)].map((match) => match[1]))).toEqual(new Set(Object.keys(SITE)));
	expect(readFileSync(join(server, "server", "server.properties"), "utf8")).toContain(`rcon.password=${SITE.MC_RCON_PASSWORD}`);
	expect(readFileSync(join(server, "server", "plugins", "lamo-telemetry.jar"), "utf8")).toBe("plugin-jar\n");
	expect(existsSync(join(checkout.home, ".config"))).toBe(false);
}, 60_000);

test("sync-server of a named set builds its server from its own settings file", () => {
	const checkout = syncing();
	const setDir = join(checkout.directory, "server-b");

	mkdirSync(join(checkout.root, "run", "sets"), { recursive: true });
	writeFileSync(
		join(checkout.root, "run", "sets", "lamo_b.env"),
		`${siteEnv({ ...SITE, MC_SERVER_PORT: "25666", MC_RCON_PORT: "25676", MC_RCON_PASSWORD: "set-b-secret" })}MC_SERVER_DIR=${setDir}\nMC_PLAYER=lamo_b\n`,
	);
	const sync = checkout.mc(["--set", "lamo_b", "sync-server"], localSettings(checkout.root));
	const written = readFileSync(join(setDir, "server", "server.properties"), "utf8");

	expect(sync.code).toBe(0);

	for (const line of ["server-port=25666", "rcon.port=25676", "rcon.password=set-b-secret"]) expect(written).toContain(line);

	expect(JSON.parse(readFileSync(join(setDir, "server", "whitelist.json"), "utf8")).map((entry: { readonly name: string }) => entry.name)).toContain("lamo_b");
	expect(readFileSync(join(setDir, "server", "plugins", "LamoTelemetry", "player_name.txt"), "utf8")).toBe("lamo_b\n");
	expect(existsSync(join(checkout.root, "server", "server.properties"))).toBe(false);
}, 60_000);
