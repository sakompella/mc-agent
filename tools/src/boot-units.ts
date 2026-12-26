import { homedir } from "node:os";
import { join } from "node:path";
import { Console, Effect, FileSystem } from "effect";
import { Command } from "effect/cli";
import { CLIENT_RESTART_S } from "./client-timing.ts";
import { CHECK_EVERY_MIN } from "./mc/idle.ts";
import { hasClient, type Settings, Sets } from "./site.ts";
import { CHECKOUT, fail, runTool, type ToolFailed } from "./tool.ts";

const TOOL = "boot-units";

/** Where a unit puts the name of the set it runs for: a template unit's instance. */
const SET = Symbol("set");

type Word = string | typeof SET;

const SAFE_WORD = /^[A-Za-z0-9_@+=:,./-]+$/;

/** A word of a systemd command line: `%`, `$`, quotes and blanks in it stay what they are. */
const word = (text: Word): string => {
	if (text === SET) return "%i";

	return SAFE_WORD.test(text) ? text : `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
};

const line = (key: string, ...words: ReadonlyArray<Word>): string => `${key}=${words.map(word).join(" ")}`;

export interface UnitFile {
	readonly name: string;
	readonly text: string;
}

export interface UnitPlan {
	readonly root: string;
	/** The shell file that sets up the host's environment (`~/lamo/env.sh`); the units run their commands after sourcing it. */
	readonly envFile: string | undefined;
	/** The addresses the run viewer listens on. */
	readonly viewerHosts: ReadonlyArray<string>;
}

/** Servers and clients outweigh the default 100 when the host's CPU is saturated by other jobs (lag scan of 2026-10-29: client fps fell to 22-29). */
export const PLAY_CPU_WEIGHT = 400;

/** Runs `mc.sh idle-stop` (tools/src/mc/idle.ts). */
const IDLE_TIMER = "lamo-idle.timer";

const section = (name: string, lines: ReadonlyArray<string>): string => [`[${name}]`, ...lines, ""].join("\n");

/** The unit files of a host: a server, a client, a recording proxy and a tunnel template, each instanced by set name, the idle check with its timer, and the run viewer. */
export const unitFiles = ({ root, envFile, viewerHosts }: UnitPlan): ReadonlyArray<UnitFile> => {
	const command = (...words: ReadonlyArray<Word>): ReadonlyArray<Word> => (envFile === undefined ? ["/usr/bin/env", ...words] : [join(root, "tools", "with-env.sh"), envFile, ...words]);
	const mc = (...verb: ReadonlyArray<Word>) => command(join(root, "tools", "mc.sh"), "--set", SET, ...verb);

	// systemd reads the rest of the line as the path, so quotes would be part of it.
	const workingDirectory = `WorkingDirectory=${root.replaceAll("%", "%%")}`;

	const supervised = (restart: "on-failure" | "always", restartSeconds: number, ...more: ReadonlyArray<string>): ReadonlyArray<string> => [
		workingDirectory,
		`Restart=${restart}`,
		`RestartSec=${restartSeconds}`,
		...more,
	];

	const install = section("Install", ["WantedBy=default.target"]);

	return [
		{
			name: "lamo-server@.service",
			text: [
				section("Unit", ["Description=Paper server of set %i"]),
				section("Service", [
					"Type=exec",
					line("ExecStart", ...mc("run-server")),
					line("ExecStartPost", ...mc("wait-server")),
					...supervised("on-failure", 30, `CPUWeight=${PLAY_CPU_WEIGHT}`, "SuccessExitStatus=143", "TimeoutStartSec=300", "TimeoutStopSec=120"),
				]),
				install,
			].join("\n"),
		},
		{
			name: "lamo-client@.service",
			text: [
				section("Unit", ["Description=Hidden client of set %i", "After=lamo-server@%i.service", "PartOf=lamo-server@%i.service"]),
				section("Service", [
					"Type=exec",
					line("ExecStartPre", ...command(join(root, "client", "linux", "run.sh"), "prepare", "--set", SET)),
					line("ExecStart", ...command(join(root, "client", "linux", "run.sh"), "run", "--set", SET)),
					// `prepare` may build the Mesa of a llvmpipe set on its first start, past the default 90 s.
					...supervised("always", CLIENT_RESTART_S, `CPUWeight=${PLAY_CPU_WEIGHT}`, "TimeoutStartSec=300", "TimeoutStopSec=30"),
				]),
				install,
			].join("\n"),
		},
		{
			name: "lamo-replay@.service",
			text: [
				section("Unit", ["Description=Recording proxy of set %i (replays)", "After=lamo-server@%i.service"]),
				section("Service", ["Type=exec", line("ExecStart", ...mc("run-replay")), ...supervised("on-failure", 10, "SuccessExitStatus=130 143", "TimeoutStopSec=30")]),
				install,
			].join("\n"),
		},
		{
			name: "lamo-tunnel@.service",
			text: [
				section("Unit", ["Description=SSH tunnel to the bridge of set %i on its Mac"]),
				section("Service", ["Type=exec", line("ExecStart", ...mc("tunnel")), ...supervised("on-failure", 15)]),
				install,
			].join("\n"),
		},
		{
			name: "lamo-idle.service",
			text: [
				section("Unit", ["Description=Stop the Minecraft stacks nobody uses"]),
				section("Service", ["Type=oneshot", line("ExecStart", ...command(join(root, "tools", "mc.sh"), "idle-stop")), workingDirectory]),
			].join("\n"),
		},
		{
			name: IDLE_TIMER,
			text: [section("Unit", ["Description=Idle check of the Minecraft stacks"]), section("Timer", [`OnCalendar=*:0/${CHECK_EVERY_MIN}`]), section("Install", ["WantedBy=timers.target"])].join("\n"),
		},
		{
			name: "lamo-viewer.service",
			text: [
				section("Unit", ["Description=Run viewer"]),
				section("Service", [
					"Type=exec",
					line("ExecStart", ...command("nix", "develop", "--command", "bun", "run-viewer/src/server/main.ts", ...viewerHosts.flatMap((host) => ["--host", host]))),
					...supervised("on-failure", 10),
				]),
				install,
			].join("\n"),
		},
	];
};

/**
 * The unit instances a set needs on this host: its server when the server runs here (not for a player of another set's server, MC_PLAYER_OF), with its recording proxy when it has
 * MC_REPLAY_PORT; and when the set has a client, that client when it runs here, or a tunnel when it is on a Mac.
 */
export const instancesOf = (set: string, settings: Settings): ReadonlyArray<string> => {
	const replay = settings.get("MC_REPLAY_PORT") ? [`lamo-replay@${set}.service`] : [];
	const server = settings.get("MC_SERVER_SSH") || settings.get("MC_PLAYER_OF") ? [] : [`lamo-server@${set}.service`, ...replay];
	const tunnel = settings.get("MC_CLIENT_PLATFORM") === "Darwin" ? [`lamo-tunnel@${set}.service`] : [];
	const client = settings.get("MC_CLIENT_SSH") ? tunnel : [`lamo-client@${set}.service`];

	return [...server, ...(hasClient(set, settings) ? client : [])];
};

export interface Manager {
	readonly systemctl: (args: ReadonlyArray<string>) => Effect.Effect<void, ToolFailed>;
}

/** Writes the unit files into `directory`, tells the user manager about them and enables the viewer and the instances every set needs, not the idle check's timer: whether idle stacks stop is the host's choice (RUNBOOK.md, "Idle stop"). Starts nothing. */
export const installUnits = (plan: UnitPlan, directory: string, manager: Manager) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const sets = yield* Sets;
		const names = yield* sets.names;
		const instances = (yield* Effect.forEach(names, (name) => Effect.map(sets.settings(name), (settings) => instancesOf(name, settings)))).flat();
		const files = unitFiles(plan);

		yield* fs.makeDirectory(directory, { recursive: true });
		yield* Effect.forEach(files, (file) => fs.writeFileString(join(directory, file.name), file.text));
		yield* manager.systemctl(["daemon-reload"]);
		yield* manager.systemctl(["enable", "lamo-viewer.service", ...instances]);

		return instances;
	});

const tailnetAddress = Effect.promise(async () => {
	const found = Bun.spawn(["tailscale", "ip", "-4"], { stdout: "pipe", stderr: "ignore" });
	const text = await new Response(found.stdout).text();

	return (await found.exited) === 0 ? text.trim() : "";
}).pipe(Effect.catchDefect(() => Effect.succeed("")));

const userManager: Manager = {
	systemctl: (args) =>
		Effect.promise(async () => {
			const env = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid?.() ?? 0}` };
			const child = Bun.spawn(["systemctl", "--user", ...args], { env, stdout: "inherit", stderr: "inherit" });

			return child.exited;
		}).pipe(Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(fail(TOOL, `systemctl --user ${args.join(" ")} exited ${code}`))))),
};

if (import.meta.main) {
	const program = Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (process.platform !== "linux") return yield* fail(TOOL, "systemd user units are for Linux hosts; a Mac runs its client as a LaunchAgent (tools/mc-plists.ts)");

		const home = homedir();
		const envFile = join(home, "lamo", "env.sh");
		const tailnet = yield* tailnetAddress;
		const plan = { root: CHECKOUT, envFile: (yield* fs.exists(envFile)) ? envFile : undefined, viewerHosts: ["127.0.0.1", ...(tailnet === "" ? [] : [tailnet])] };
		const instances = yield* installUnits(plan, join(home, ".config", "systemd", "user"), userManager);

		yield* Console.log(
			[
				"enabled lamo-viewer.service",
				...instances.map((name) => `enabled ${name}`),
				`${IDLE_TIMER} is written, not enabled`,
				"nothing is started; start with systemctl --user start NAME, or reboot",
			].join("\n"),
		);
	}).pipe(Effect.provide(Sets.layer(CHECKOUT, {})));

	runTool(
		Command.run(
			Command.make("boot-units", {}, () => program),
			{ version: "0.0.0" },
		),
	);
}
