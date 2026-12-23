import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, executable, run, type Environment } from "./fake-host.ts";
import { BLUEMAP_SHA256, COREPROTECT_SHA256, PAPER_SHA256, pinned, removeTemporaries, RUN_SH, SITE, temporary } from "./server-run-sh-fixture.ts";

afterEach(removeTemporaries);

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

	/** Without the host's JAVA_HOME, which CI runners set, so each test picks the JDK run.sh sees. */
	const env = (extra: Readonly<Record<string, string>> = {}): Environment => {
		const outside = cleanEnvironment();

		delete outside["JAVA_HOME"];

		return { ...outside, ...SITE, PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, SERVER_DIR: server, ...extra };
	};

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

test("start runs under a Bash without BASHPID, as a Mac's Bash 3.2 is", async () => {
	const server = starting();
	const noBashpid = join(server.directory, "no-bashpid.sh");

	writeFileSync(noBashpid, "unset BASHPID\n");

	try {
		expect(run(["setsid", "bash", RUN_SH, "start"], server.env({ JAVA_HOME: server.jdk, BASH_ENV: noBashpid })).code).toBe(0);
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

test("in an Apple Container, start runs java in the pinned image with the server directory mounted and Paper's ports published on MC_SERVER_HOST; another runtime or a Linux host is refused", async () => {
	const mac = host();
	const containerArgs = join(mac.directory, "container-args");
	const env = mac.env({ MC_SERVER_RUNTIME: "apple-container" });

	mac.os("Darwin");
	executable(join(mac.bin, "container"), `#!/bin/sh\nprintf "%s\\n" "$@" > '${containerArgs}'\nexec sleep 300\n`);

	try {
		expect(run(["setsid", "bash", RUN_SH, "start"], env).code).toBe(0);

		const args = readFileSync(containerArgs, "utf8").split("\n");
		const image = args.indexOf(pinned("SERVER_IMAGE"));

		expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
		expect(args).toContain(`type=bind,source=${mac.server},target=${mac.server}`);
		expect(args.flatMap((arg, at) => (args[at - 1] === "--publish" ? [arg] : []))).toEqual(["127.0.0.1:25566:25566", "127.0.0.1:25576:25576", "127.0.0.1:8101:8101"]);
		expect(args[image + 1]).toBe("java");
		expect(args[args.indexOf("-jar") + 1]).toBe("paper-1.21.11-132.jar");
	} finally {
		process.kill(Number(readFileSync(join(mac.server, "run.pid"), "utf8")), "SIGKILL");
	}

	expect(run(["bash", RUN_SH, "start"], mac.env({ MC_SERVER_RUNTIME: "podman" })).code).toBe(2);
	mac.os("Linux");

	expect(run(["bash", RUN_SH, "start"], env).code).toBe(2);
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

	run(["sh", "-c", `(sh -c '${script}' </dev/null >/dev/null 2>&1 & echo $! > run.pid)`], cleanEnvironment(), server);

	for (let tries = 0; tries < 100 && !existsSync(join(server, "ready")); tries += 1) await Bun.sleep(50);
	const stop = run(["bash", RUN_SH, "stop"], { ...cleanEnvironment(), SERVER_DIR: server });

	expect(stop.code).toBe(0);
	expect(existsSync(join(server, "got-sigterm"))).toBe(true);
	expect(existsSync(join(server, "run.pid"))).toBe(false);
});

test("a pid file whose process runs outside the server directory is stale: status and stop leave that process alone and remove the file", () => {
	const server = temporary();
	const env = { ...cleanEnvironment(), SERVER_DIR: server };

	run(["sh", "-c", `(sleep 30 </dev/null >/dev/null 2>&1 & echo $! > ${server}/run.pid)`], cleanEnvironment());
	const stranger = Number(readFileSync(join(server, "run.pid"), "utf8"));

	try {
		expect(run(["bash", RUN_SH, "status"], env)).toMatchObject({ code: 1, stdout: "stopped\n" });
		expect(run(["bash", RUN_SH, "stop"], env)).toMatchObject({ code: 0, stdout: "not running\n" });
		expect(() => process.kill(stranger, 0)).not.toThrow();
		expect(existsSync(join(server, "run.pid"))).toBe(false);
	} finally {
		process.kill(stranger, "SIGKILL");
	}
});

test("a start while another start of the server directory runs leaves its worlds alone", async () => {
	const linux = host();
	const world = join(linux.server, "world", "level.dat");

	linux.os("Linux");
	mkdirSync(join(linux.server, "world"), { recursive: true });
	writeFileSync(world, "");
	const holding = 'open(my $lock, ">", $ARGV[0]) or exit 1; flock($lock, LOCK_EX) or exit 1; $| = 1; print "locked\\n"; sleep 30';
	const first = Bun.spawn(["perl", "-MFcntl=:flock", "-e", holding, join(linux.server, "start.lock")], { stdout: "pipe" });

	try {
		await first.stdout.getReader().read();
		const second = linux.runSh(["start", "--fresh"]);

		expect(second.code).toBe(1);
		expect(existsSync(world)).toBe(true);
		expect(linux.called()).not.toContain("curl");
	} finally {
		first.kill("SIGKILL");
	}
});
