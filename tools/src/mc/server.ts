import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { quote } from "../shell.ts";
import { chomp, type Environment, Exit, must, out, pipe, run, type Spawn, words } from "./process.ts";
import { type McSet, required } from "./settings.ts";

/** A command line and the environment it runs with. */
export interface Command {
	readonly argv: ReadonlyArray<string>;
	readonly env: Environment;
}

/** The server of a set: server/run.sh in its server directory, on this host or on the host MC_SERVER_SSH reaches. */
export interface ServerSide {
	readonly where: string;
	/** MC_SERVER_DIR: the directory that holds server/, on the server's host. */
	readonly dir: string;
	readonly overSsh: boolean;
	/** A shell command line on the server's host. */
	on(command: string): Command;
	/** server/run.sh of the server directory with `args`. */
	runSh(...args: ReadonlyArray<string>): Command;
	/** server/run.sh of this checkout on the server directory `dir`, on this host. */
	runShIn(dir: string, ...args: ReadonlyArray<string>): Command;
	/** The console log of the server's last start, undefined when it cannot be read. */
	log(): Promise<string | undefined>;
	/** The last lines of the console log, followed when `follow`; its value is tail's exit code. */
	tail(follow: boolean): Promise<number>;
}

/** What run.sh reads of the set's settings: MC_SERVER_RUNTIME, and with it MC_SERVER_HOST, where a container's ports are published. None for a server that runs natively. */
const runtimeOf = (set: McSet): Environment => (set.value("MC_SERVER_RUNTIME") ? { MC_SERVER_RUNTIME: set.value("MC_SERVER_RUNTIME"), MC_SERVER_HOST: set.value("MC_SERVER_HOST") } : {});

export const serverSide = (set: McSet): ServerSide => {
	const ssh = words(set.value("MC_SERVER_SSH"));
	const runShIn = (dir: string, ...args: ReadonlyArray<string>): Command => ({ argv: [join(set.root, "server", "run.sh"), ...args], env: { ...set.env, ...runtimeOf(set), SERVER_DIR: dir } });

	if (ssh.length === 0) {
		const dir = set.value("MC_SERVER_DIR") || set.root;
		const consoleLog = `${dir}/server/logs/console-paper.log`;

		return {
			where: "server/run.sh on this Mac",
			dir,
			overSsh: false,
			on: (command) => ({ argv: ["bash", "-c", command], env: set.env }),
			runSh: (...args) => runShIn(`${dir}/server`, ...args),
			runShIn,
			log: async () => (existsSync(consoleLog) ? readFileSync(consoleLog, "utf8") : undefined),
			tail: async (follow) => (await run(["tail", "-n", "20", ...(follow ? ["-F"] : []), consoleLog], { env: set.env })).code,
		};
	}

	const dir = required(set, "MC_SERVER_DIR", "MC_SERVER_DIR must name the server directory on the ssh host");
	const server = quote(`${dir}/server`);
	const sourced = set.value("MC_SERVER_ENV") ? `. ${quote(set.value("MC_SERVER_ENV"))} && ` : "";
	const on = (command: string): Command => ({ argv: [...ssh, `${sourced}${command}`], env: set.env });
	const consoleLog = `${server}/logs/console-paper.log`;

	return {
		where: "server/run.sh over ssh",
		dir,
		overSsh: true,
		on,
		runSh: (...args) => on(`bash ${server}/run.sh ${args.join(" ")}`),
		runShIn,
		log: async () => {
			const ran = await run(on(`cat ${consoleLog}`).argv, { env: set.env, stdout: "pipe" });

			return ran.code === 0 ? ran.stdout : undefined;
		},
		tail: async (follow) => (await run(on(`tail -n 20 ${follow ? "-F" : ""} ${consoleLog}`).argv, { env: set.env })).code,
	};
};

/** Runs `command`; a nonzero exit ends the script. Its stdout is the value, or goes to this program's stdout when `spawn.stdout` says so. */
export const runCommand = (command: Command, spawn: Omit<Spawn, "env"> = {}): Promise<string> => must(command.argv, { ...spawn, env: command.env });

/** The settings the server host needs of its set. */
const SITE_KEYS = ["MC_SERVER_HOST", "MC_SERVER_PORT", "MC_RCON_PORT", "MC_RCON_PASSWORD", "MC_PLAYER", "MC_BLUEMAP_PORT", "MC_MAX_PLAYERS"];

/**
 * The files the server side needs from the checkout, laid out as in the repo under MC_SERVER_DIR on the ssh host: server/, setup-server bundled into one file that needs only bun
 * (tools/src/setup-server.js, which server/run.sh runs where the checkout's .ts is missing), and the settings server.properties is made from (mode 600: one is the RCON password),
 * with the set's MC_PLAYER for the whitelist.
 */
const exportToServer = async (set: McSet, server: ServerSide): Promise<void> => {
	const dir = quote(server.dir);
	const stage = mkdtempSync(join(tmpdir(), "mc-export-"));

	try {
		const tracked = (await must(["git", "-C", set.root, "ls-files", "-z", "server"], { env: set.env })).split("\0").filter((file) => file !== "");

		for (const file of tracked) {
			mkdirSync(dirname(join(stage, file)), { recursive: true });
			copyFileSync(join(set.root, file), join(stage, file));
		}

		await must([process.execPath, "build", join(set.root, "tools", "src", "setup-server.ts"), "--target=bun", "--outfile", join(stage, "tools", "src", "setup-server.js")], {
			env: set.env,
			stdout: "ignore",
		});
		await pipe(["tar", "-C", stage, "--no-xattrs", "-cf", "-", "server", "tools"], server.on(`mkdir -p ${dir} && tar -xf - -C ${dir}`).argv, { env: { ...set.env, COPYFILE_DISABLE: "1" } });
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}

	const settings = SITE_KEYS.flatMap((key) => (set.value(key) === "" ? [] : [`${key}=${quote(set.value(key))}\n`]));

	await runCommand(server.on(`mkdir -p ${dir}/run && umask 077 && cat > ${dir}/run/site.env`), { stdin: Buffer.from(settings.join("")), stdout: "inherit" });
};

/**
 * Builds the lamo-telemetry plugin on the JDK the server runs on (the jar is reproducible), copies it next to its sha256 check, then moves it into plugins/ in one rename so a
 * running server never sees a half-written jar. Paper loads it on the next restart.
 */
const installPlugin = async (set: McSet, server: ServerSide, dir: string): Promise<void> => {
	const plugins = quote(`${dir}/plugins`);
	const source = join(set.root, "server-plugin", "lamo-telemetry");
	const jar = join(source, "build", "libs", "lamo-telemetry.jar");
	const jdk = chomp(await runCommand(server.runShIn(join(set.root, "server"), "java-home")));

	await must([join(source, "gradlew"), "--no-daemon", "-Pkotlin.compiler.execution.strategy=in-process", "-q", "jar"], { env: { ...set.env, JAVA_HOME: jdk }, cwd: source, stdout: "inherit" });

	const sha = new Bun.CryptoHasher("sha256").update(readFileSync(jar)).digest("hex");

	await runCommand(server.on(`mkdir -p ${plugins}/LamoTelemetry && cat > ${plugins}/lamo-telemetry.jar.new`), { stdin: Bun.file(jar), stdout: "inherit" });

	const copied = await runCommand(server.on(`sha256sum ${plugins}/lamo-telemetry.jar.new 2>/dev/null || shasum -a 256 ${plugins}/lamo-telemetry.jar.new`));
	const remoteSha = copied.split("\n")[0]?.split(" ")[0] ?? "";

	if (remoteSha !== sha) {
		await run(server.on(`rm -f ${plugins}/lamo-telemetry.jar.new`).argv, { env: set.env });

		throw new Exit(1, `lamo-telemetry sha256 mismatch: built ${sha}, server copy ${remoteSha}`);
	}

	await runCommand(server.on(`mv ${plugins}/lamo-telemetry.jar.new ${plugins}/lamo-telemetry.jar`), { stdout: "inherit" });
	await runCommand(server.on(`cat > ${plugins}/LamoTelemetry/player_name.txt`), { stdin: Buffer.from(`${set.player}\n`), stdout: "inherit" });
	out(`lamo-telemetry.jar sha256 ${sha} (restart the server to load a changed jar)\n`);
};

/**
 * Makes a server directory from what is in git plus the set's settings: the pinned Paper jar, server.properties, whitelist, tracked config and the lamo-telemetry plugin.
 * `target` defaults to MC_SERVER_DIR/server. Worlds, logs and anything else already there stay. Safe to repeat. Over ssh it first copies the tracked files there, and the
 * directory is not a choice: the server runs in MC_SERVER_DIR/server.
 */
export const syncServer = async (set: McSet, server: ServerSide, target: string | undefined): Promise<void> => {
	const home = `${server.dir}/server`;
	const dir = target || home;

	if (server.overSsh) {
		if (dir !== home) throw new Exit(2, `over ssh the server directory is ${home}, where the server runs; not ${dir}`);

		await exportToServer(set, server);
		await runCommand(server.on(`SERVER_DIR=${quote(dir)} bash ${quote(`${server.dir}/server/run.sh`)} setup`), { stdout: "inherit" });
	} else {
		await runCommand(server.runShIn(dir, "setup"), { stdout: "inherit" });
	}

	await installPlugin(set, server, dir);
	out("synced\n");
};
