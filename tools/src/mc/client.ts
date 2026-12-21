import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { quote } from "../shell.ts";
import { bridgeGet, type Health } from "./game.ts";
import { launchdClient } from "./launchd.ts";
import { chomp, type Environment, must, out, run, words } from "./process.ts";
import { type McSet, required } from "./settings.ts";

/** The hidden client of a set, wherever it runs: what tools/mc.sh starts, stops and reads it with. */
export interface ClientSide {
	readonly where: string;
	readonly bridgeWhere: string;
	/** Where this host keeps the set's run files: the guard breach record, the client's logs and the default bridge token. */
	readonly runDir: string;
	/** Whether the client runs on this Mac under the guard, with its memory log and guard log here. */
	readonly guarded: boolean;
	prepare(): Promise<void>;
	start(): Promise<void>;
	stop(): Promise<void>;
	restart(): Promise<void>;
	/** Prints the client's state. */
	state(): Promise<void>;
	/** The last lines of the client's log, followed when `follow`; its value is tail's exit code. */
	tail(follow: boolean): Promise<number>;
	health(): Promise<Health>;
}

const DEFAULT_PORT = "8766";

/** curl's exit code for an HTTP status of 400 or more: `run.sh health` got an answer, such as a stale client's 503, as the Mac's `bridgeGet` counts one. */
const CURL_HTTP_ERROR = 22;

/** The checkout's own player, whose bridge token is run/bridge-token; empty when client/player_name.txt is unreadable. */
const defaultPlayer = (root: string): string => {
	try {
		return readFileSync(join(root, "client", "player_name.txt"), "utf8").replace(/\s/g, "");
	} catch {
		return "";
	}
};

/** A client on a Mac reached over ssh: the Mac's own tools/mc.sh runs it under launchd, and its bridge is reached here through the set's tunnel. */
const macOverSsh = (set: McSet): ClientSide => {
	const ssh = words(set.value("MC_CLIENT_SSH"));
	const dir = required(set, "MC_CLIENT_DIR", "MC_CLIENT_DIR must name the checkout on the client host");
	const port = set.value("MC_CLIENT_PORT") || DEFAULT_PORT;
	const runDir = join(set.root, "run");
	const onMac = (verb: string) => must([...ssh, `cd ${quote(dir)} && bash tools/mc.sh --set ${quote(set.name)} ${verb}`], { env: set.env, stdout: "inherit" });

	const client: ClientSide = {
		where: "launchd on the client host over ssh",
		bridgeWhere: `127.0.0.1:${port} through the SSH tunnel`,
		runDir,
		guarded: false,
		prepare: async () => undefined,
		start: async () => void (await onMac("start-client")),
		stop: async () => void (await onMac("stop-client")),
		restart: async () => {
			await client.stop();
			await client.start();
		},
		state: async () => void (await onMac("client-status")),
		tail: async (follow) => (await run([...ssh, `tail -n 20 ${follow ? "-F " : ""}${quote(`${dir}/run/client/${set.player}/logs/client.log`)}`], { env: set.env })).code,
		health: () => bridgeGet(`http://127.0.0.1:${port}/health`, set.value("MC_CLIENT_TOKEN_FILE") || join(runDir, "bridge-token")),
	};

	return client;
};

/** A client under cage on a Linux host, this one or the one MC_CLIENT_SSH reaches: that checkout's client/linux/run.sh runs it. */
const linuxClient = (set: McSet): ClientSide => {
	const ssh = words(set.value("MC_CLIENT_SSH"));
	const remote = ssh.length > 0;
	const dir = remote ? required(set, "MC_CLIENT_DIR", "MC_CLIENT_DIR must name the checkout on the client host") : set.root;
	const sourced = set.value("MC_CLIENT_ENV") ? `. ${quote(set.value("MC_CLIENT_ENV"))} && ` : "";
	const onClient = (command: string): ReadonlyArray<string> => (remote ? [...ssh, `${sourced}${command}`] : ["bash", "-c", command]);
	const port = set.value("MC_CLIENT_PORT") || DEFAULT_PORT;
	const tokenFile = set.value("MC_CLIENT_TOKEN_FILE");
	const tokenOption = tokenFile ? ` --token-file ${quote(tokenFile)}` : "";

	const runSh = (verb: string, ...more: ReadonlyArray<string>) =>
		onClient(`bash ${quote(`${dir}/client/linux/run.sh`)} ${verb} --name ${set.player} --port ${port}${tokenOption}${more.map((word) => ` ${word}`).join("")}`);

	const running = async (): Promise<boolean> => (await run(runSh("status"), { env: set.env, stdout: "ignore" })).code === 0;
	const defaultToken = set.player === defaultPlayer(set.root) ? "run/bridge-token" : `run/client/${set.player}/bridge-token`;

	const client: ClientSide = {
		where: remote ? "cage on the client host over ssh" : "cage on this host",
		bridgeWhere: `127.0.0.1:${port} on the client host (token: ${tokenFile || defaultToken} there)`,
		runDir: join(set.root, "run"),
		guarded: false,
		prepare: async () => undefined,
		start: async () => {
			if (await running()) return out("client already running\n");

			const renderer = set.value("MC_CLIENT_RENDERER") ? ["--renderer", set.value("MC_CLIENT_RENDERER")] : [];
			const fastTicks = set.value("MC_CLIENT_FAST_TICKS") ? ["--fast-ticks", set.value("MC_CLIENT_FAST_TICKS")] : [];

			await must(
				runSh(
					"start",
					"--node",
					set.value("MC_CLIENT_NODE") || "128",
					...renderer,
					...fastTicks,
					"--server",
					`${set.value("MC_SERVER_HOST") || "127.0.0.1"}:${set.value("MC_SERVER_PORT") || "25565"}`,
				),
				{
					env: set.env,
					stdout: "inherit",
				},
			);
		},
		stop: async () => void (await must(runSh("stop"), { env: set.env, stdout: "inherit" })),
		restart: async () => {
			await client.stop();
			await client.start();
		},
		state: async () => out(`  ${chomp((await run(runSh("status"), { env: set.env, stdout: "pipe" })).stdout)}\n`),
		tail: async (follow) => (await run(onClient(`tail -n 20 ${follow ? "-F " : ""}${quote(`${dir}/run/client/${set.player}/client.log`)}`), { env: set.env })).code,
		health: async () => {
			const ran = await run(runSh("health"), { env: set.env, stdout: "pipe" });

			return { answered: ran.code === 0 || ran.code === CURL_HTTP_ERROR, body: ran.stdout };
		},
	};

	return client;
};

/** The environment for the user manager's systemctl, whatever XDG_RUNTIME_DIR the caller has. */
const userManager = (set: McSet): Environment => ({ ...set.env, XDG_RUNTIME_DIR: `/run/user/${userInfo().uid}` });

/** The set's client unit `lamo-client@SET` (tools/src/boot-units.ts), when install-units enabled it on this host, which may have no systemd. */
const enabledUnit = async (set: McSet): Promise<string | undefined> => {
	const unit = `lamo-client@${set.name}.service`;

	if (Bun.which("systemctl", { PATH: set.env["PATH"] ?? "" }) === null) return undefined;

	const enabled = await run(["systemctl", "--user", "is-enabled", "--quiet", unit], { env: userManager(set), stdout: "ignore", stderr: "ignore" });

	return enabled.code === 0 ? unit : undefined;
};

/**
 * A client on this Linux host whose boot unit supervises it: starting it any other way would leave a second client of the set holding its bridge port. A stop also ends a client
 * that run.sh started outside the unit, which would keep the unit's own client from starting.
 */
const unitClient = (set: McSet, unit: string, linux: ClientSide): ClientSide => {
	const manage = async (verb: string): Promise<void> => void (await must(["systemctl", "--user", verb, unit], { env: userManager(set), stdout: "inherit" }));

	const stop = async (): Promise<void> => {
		await manage("stop");
		await linux.stop();
	};

	const restart = async (): Promise<void> => {
		await stop();
		await manage("start");
	};

	return { ...linux, where: `${unit} on this host`, start: () => manage("start"), stop, restart };
};

/** The client of `set` as tools/mc.sh finds it: a Mac over ssh, a Linux host (over ssh, or this one, through its boot unit when it has one), else a LaunchAgent on this Mac. */
export const clientSide = async (set: McSet): Promise<ClientSide> => {
	if (set.value("MC_CLIENT_SSH") && (set.value("MC_CLIENT_PLATFORM") || "Linux") === "Darwin") return macOverSsh(set);

	if (set.value("MC_CLIENT_SSH")) return linuxClient(set);

	if (chomp(await must(["uname", "-s"], { env: set.env })) !== "Linux") return launchdClient(set);

	const unit = await enabledUnit(set);

	return unit === undefined ? linuxClient(set) : unitClient(set, unit, linuxClient(set));
};
