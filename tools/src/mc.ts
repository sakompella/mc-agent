import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_JOIN_S } from "./client-timing.ts";
import { type ClientSide, clientSide } from "./mc/client.ts";
import { playerOnline, rcon, healthy } from "./mc/game.ts";
import { checkIdle, forgetIdleStop, serversHere, sharedServer, wake } from "./mc/idle.ts";
import { chomp, type Environment, err, Exit, foreground, out, outBytes, run, waitFor, words } from "./mc/process.ts";
import { runCommand, type ServerSide, serverSide, syncServer } from "./mc/server.ts";
import { type McSet, required, selectSet } from "./mc/settings.ts";
import { CHECKOUT } from "./tool.ts";

const USAGE =
	"usage: tools/mc.sh [--set NAME] up | reset | down | status | start-client | stop-client | restart-client | sync-server [DIR] | wake | idle-stop | run-server | wait-server | run-replay | tunnel | logs [-f] [server|client|guard]; tools/mc.sh install-units";

/** What a player of another set's server (tools/clients.sh) cannot run: it owns no server, so only its client commands apply. */
const SERVER_VERBS = new Set(["up", "down", "sync-server", "run-server", "run-replay"]);

/** What needs the stack up, so it first starts one that the idle check stopped (tools/src/mc/idle.ts), and counts as a use of it. */
const WAKING_VERBS = new Set(["up", "reset", "start-client", "restart-client", "wake"]);

/** Open plains with a clear view (seed 424242). */
const SPAWN_XYZ = "900 77 101";

const SPAWN_POSE = "900.5 77 101.5 0 5";

/**
 * After a client start the player must be in the server's list. A client whose connect failed stays on the menu's "Failed to connect" screen, so it is restarted, up to
 * JOIN_TRIES starts in all, and the command fails if it never joins (#259).
 */
const JOIN_TRIES = 3;

/** Force-loaded chunks keep ticking; a killed live_eval leaves its arenas loaded (3072 chunks once cost ~7 ms per tick). */
const SCENE = [
	"forceload remove all",
	"time set noon",
	"weather clear",
	"difficulty peaceful",
	"gamerule spawn_mobs false",
	"gamerule advance_time false",
	"gamerule advance_weather false",
	`setworldspawn ${SPAWN_XYZ}`,
];

/** The set, its server and its client, as one command of tools/mc.sh sees them. The client is found on first use, so a command that needs none asks no host about it; a set without one refuses it. */
interface Stack {
	readonly set: McSet;
	readonly server: ServerSide;
	readonly client: () => Promise<ClientSide>;
}

const said = async (stack: Stack, command: string): Promise<string> => {
	const answer = await rcon(stack.set.root, stack.set.env, stack.set.name, command);

	if (!answer.ok) err(`${answer.text}\n`);

	return answer.ok ? chomp(answer.text) : "";
};

const isOnline = async (stack: Stack): Promise<boolean> => {
	const answer = await rcon(stack.set.root, stack.set.env, stack.set.name, "list");

	if (!answer.ok) err(`${answer.text}\n`);

	return answer.ok && playerOnline(answer.text, stack.set.player);
};

const surely = (done: boolean): void => {
	if (!done) throw new Exit(1);
};

const placePlayer = async (stack: Stack): Promise<void> => {
	out(`rcon: ${await said(stack, `spawnpoint ${stack.set.player} ${SPAWN_XYZ}`)}\n`);
	out(`rcon: ${await said(stack, `tp ${stack.set.player} ${SPAWN_POSE}`)}\n`);
};

const serverStart = async (stack: Stack): Promise<void> => {
	const status = stack.server.runSh("status");

	if ((await run(status.argv, { env: status.env, stdout: "ignore" })).code === 0) return out("server already running\n");

	await syncServer(stack.set, stack.server, undefined);
	await runCommand(stack.server.runSh("start"), { stdout: "inherit" });
};

/** Only the host that has the server's RCON settings checks that the player joined; a Mac's own run of tools/mc.sh, over ssh, does not. */
const clientJoined = async (stack: Stack): Promise<void> => {
	const { set } = stack;
	const client = await stack.client();

	if (!set.value("MC_RCON_PASSWORD")) return;

	for (let start = 1; start <= JOIN_TRIES; start += 1) {
		if (await waitFor(CLIENT_JOIN_S, `${set.player} to join set ${set.name}'s server`, () => isOnline(stack))) return;

		if (start < JOIN_TRIES) {
			err(`restarting the client of ${set.player} (start ${start + 1} of ${JOIN_TRIES})\n`);
			await client.restart();
		}
	}

	throw new Exit(1, `mc.sh: ${set.player} did not join set ${set.name}'s server after ${JOIN_TRIES} client starts`);
};

const prepareClient = async (client: ClientSide): Promise<void> => {
	const breach = join(client.runDir, "guard-breach.json");

	mkdirSync(join(client.runDir, "logs"), { recursive: true });

	if (existsSync(breach)) {
		out("clearing an earlier guard breach record:\n");
		outBytes(readFileSync(breach).subarray(0, 200));
		out("\n");
		renameSync(breach, join(client.runDir, "guard-breach.previous.json"));
	}

	await client.prepare();
};

const up = async (stack: Stack): Promise<void> => {
	const { set, server } = stack;
	const client = set.hasClient ? await stack.client() : undefined;

	if (client !== undefined) await prepareClient(client);

	await serverStart(stack);
	surely(await waitFor(240, "server Done", async () => (await server.log())?.includes("Done (") === true));

	for (const command of SCENE) out(`rcon: ${command} -> ${await said(stack, command)}\n`);

	if (client === undefined) return out(`up. set ${set.name} has no client\n`);

	await client.start();
	surely(await waitFor(180, "bridge /health", async () => healthy(await client.health())));
	surely(await waitFor(60, "player online", () => isOnline(stack)));
	await placePlayer(stack);
	out(`up. bridge: ${client.bridgeWhere}\n`);
};

const down = async (stack: Stack): Promise<void> => {
	let clientCode = 0;

	try {
		if (stack.set.hasClient) await (await stack.client()).stop();
	} catch (failure) {
		if (!(failure instanceof Exit)) throw failure;

		clientCode = failure.code;
		err(`client stop failed (exit ${clientCode}); stopping the server anyway\n`);
	}

	await runCommand(stack.server.runSh("stop"), { stdout: "inherit" });
	const shared = sharedServer(stack.set.root, stack.set.env, stack.set.name);

	if (shared !== undefined) forgetIdleStop(shared);
	out("down\n");

	if (clientCode !== 0) throw new Exit(clientCode);
};

/** The newest guard log of the hidden client, empty when there is none. */
const guardLog = (root: string): string => {
	const dir = join(root, "logs", "hidden-client");
	const logs = existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("guard-world-") && name.endsWith(".jsonl")) : [];

	return logs.map((name) => join(dir, name)).toSorted((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? "";
};

const lastLines = (text: string, count: number): ReadonlyArray<string> => text.replace(/\n$/, "").split("\n").slice(-count);

/** The memory log and the guard of a client on this Mac. */
const guardStatus = async (set: McSet, client: ClientSide): Promise<void> => {
	const rss = join(client.runDir, "logs", "client-rss.log");
	const log = guardLog(set.root);
	const breach = join(client.runDir, "guard-breach.json");

	out("== client memory\n");
	out(
		existsSync(rss)
			? lastLines(readFileSync(rss, "utf8"), 3)
					.map((line) => `${line}\n`)
					.join("")
			: "  no samples yet\n",
	);
	out("== guard\n");

	if (log === "") {
		out("  no guard log\n");
	} else {
		const size = chomp((await run(["du", "-h", log], { env: set.env, stdout: "pipe" })).stdout).split("\t")[0] ?? "";

		out(`  ${log} (${size})\n`);
		out(
			lastLines(readFileSync(log, "utf8"), 4)
				.map((line) => `${line.slice(0, 300)}\n`)
				.join(""),
		);
	}

	if (existsSync(breach)) {
		out("!! GUARD BREACH:\n");
		outBytes(readFileSync(breach).subarray(0, 300));
		out("\n");
	}
};

const status = async (stack: Stack): Promise<void> => {
	const { set, server } = stack;
	const client = set.hasClient ? await stack.client() : undefined;
	const serverStatus = server.runSh("status");

	if (client === undefined) {
		out("== client\n  none: the set is a server only\n");
	} else {
		out(`== client (${client.where})\n`);
		await client.state();
	}

	out(`== server (${server.where})\n`);
	out(`  ${chomp((await run(serverStatus.argv, { env: serverStatus.env, stdout: "pipe" })).stdout)}\n`);
	out(`== server address\n  ${set.value("MC_SERVER_HOST") || "127.0.0.1"}:${set.value("MC_SERVER_PORT") || "25565"}\n`);

	if (client === undefined) return;

	out("== bridge /health\n");

	const health = await client.health();

	out(`${health.body}${health.answered ? "" : "unreachable\n"}\n`);

	if (client.guarded) await guardStatus(set, client);
};

const logs = async (stack: Stack, args: ReadonlyArray<string>): Promise<number> => {
	const { set, server } = stack;
	const follow = args[0] === "-f";
	const which = args[follow ? 1 : 0] || "all";

	if (which === "server" || (which === "all" && !set.hasClient)) return server.tail(follow);

	const client = await stack.client();

	if (which === "client" || (which === "all" && !client.guarded)) return client.tail(follow);

	if (which !== "guard" && which !== "all") throw new Exit(2, `unknown log: ${which}`);

	const files = which === "guard" ? [guardLog(set.root)] : [join(client.runDir, "logs", "client.log"), guardLog(set.root)];

	return (await run(["tail", "-n", "20", ...(follow ? ["-F"] : []), ...files], { env: set.env })).code;
};

const onThisHost = (stack: Stack): void => {
	if (stack.server.overSsh) throw new Exit(2, `set ${stack.set.name}'s server runs over ssh; run this on the server host`);
};

/** The server of this host in the foreground, for its boot unit. Set up first, as start does. */
const runServer = async (stack: Stack): Promise<number> => {
	onThisHost(stack);
	await runCommand(stack.server.runSh("setup"), { stdout: "inherit" });
	const server = stack.server.runSh("run");

	return foreground(server.argv, server.env);
};

/** The set's recording proxy in the foreground, for its boot unit: it takes MC_SERVER_PORT, and Paper listens on MC_REPLAY_PORT. */
const runReplay = (stack: Stack): Promise<number> => {
	onThisHost(stack);

	if (!stack.set.value("MC_REPLAY_PORT")) throw new Exit(2, `set ${stack.set.name} has no MC_REPLAY_PORT, so it records no replays`);

	return foreground([process.execPath, join(stack.set.root, "tools", "src", "replay-proxy.ts"), "serve"], stack.set.env);
};

/**
 * The bridge port of a client on a Mac, forwarded to this host over ssh, in the foreground, for its boot unit. The far end is the ssh host's own loopback, or MC_TUNNEL_TARGET
 * as that host sees it (a Mac behind a Lima VM: host.lima.internal).
 */
const tunnel = (stack: Stack): Promise<number> => {
	const { set } = stack;

	if (!set.value("MC_CLIENT_SSH") || set.value("MC_CLIENT_PLATFORM") !== "Darwin") throw new Exit(2, `set ${set.name}'s client is not on a Mac over ssh; there is no tunnel`);

	const port = required(set, "MC_CLIENT_PORT");
	const [ssh = "ssh", ...options] = words(set.value("MC_CLIENT_SSH"));
	const forward = `127.0.0.1:${port}:${set.value("MC_TUNNEL_TARGET") || "127.0.0.1"}:${port}`;

	return foreground([ssh, "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-L", forward, ...options], set.env);
};

type Verb = (stack: Stack, args: ReadonlyArray<string>) => Promise<number | void>;

const VERBS: ReadonlyMap<string, Verb> = new Map<string, Verb>([
	["up", up],
	["wake", async () => undefined],
	["reset", placePlayer],
	["down", down],
	["status", status],
	[
		"start-client",
		async (stack) => {
			const client = await stack.client();

			await client.prepare();
			await client.start();
			await clientJoined(stack);
		},
	],
	["stop-client", async (stack) => (await stack.client()).stop()],
	["client-status", async (stack) => (await stack.client()).state()],
	[
		"restart-client",
		async (stack) => {
			await (await stack.client()).restart();
			await clientJoined(stack);
		},
	],
	["sync-server", (stack, args) => syncServer(stack.set, stack.server, args[0])],
	["run-server", runServer],
	["run-replay", runReplay],
	["wait-server", async (stack) => surely(await waitFor(240, "server RCON", async () => (await rcon(stack.set.root, stack.set.env, stack.set.name, "list")).ok))],
	["tunnel", tunnel],
	["install-units", (stack, args) => foreground([process.execPath, join(stack.set.root, "tools", "src", "boot-units.ts"), ...args], stack.set.env)],
	["logs", logs],
]);

const stackOf = (set: McSet): Stack => {
	let client: Promise<ClientSide> | undefined;

	const clientOf = (): Promise<ClientSide> => {
		if (!set.hasClient) throw new Exit(2, `set ${set.name} has no client (no MC_CLIENT_PORT): it is a server only`);

		return (client ??= clientSide(set));
	};

	return { set, server: serverSide(set), client: clientOf };
};

/** The idle check of every server on this host, or of the one of the set `--set` names. */
const idleStop = async (root: string, env: Environment, name: string | undefined): Promise<number> => {
	const one = name === undefined ? undefined : sharedServer(root, env, name);

	if (name !== undefined && one === undefined) throw new Exit(2, `set ${name}'s server is not on this host`);

	let code = 0;

	for (const server of one === undefined ? serversHere(root, env) : [one]) {
		try {
			await checkIdle(server);
		} catch (failure) {
			if (!(failure instanceof Exit)) throw failure;

			err(`${server.owner.name}: ${failure.message}\n`);
			code = failure.code;
		}
	}

	return code;
};

/** tools/mc.sh: the persistent Minecraft stack of a set (RUNBOOK.md). Its value is the exit code. */
export const runMc = async (argv: ReadonlyArray<string>, env: Environment = process.env, root: string = CHECKOUT): Promise<number> => {
	try {
		const { set, args } = selectSet(root, argv, env);
		const [verb = "", ...rest] = args;
		const serverOf = set.value("MC_PLAYER_OF");

		if (serverOf && SERVER_VERBS.has(verb)) throw new Exit(2, `set ${set.name} is a player of ${serverOf}'s server; run '${verb}' on set ${serverOf}`);

		if (verb === "idle-stop") return await idleStop(root, env, argv[0] === "--set" ? set.name : undefined);

		const command = VERBS.get(verb);

		if (command === undefined) throw new Exit(2, USAGE);

		const shared = WAKING_VERBS.has(verb) ? sharedServer(root, env, set.name) : undefined;

		if (shared !== undefined) await wake(shared, (each) => clientJoined(stackOf(each)));

		return (await command(stackOf(set), rest)) ?? 0;
	} catch (failure) {
		if (!(failure instanceof Exit)) throw failure;

		if (failure.message !== "") err(`${failure.message}\n`);

		return failure.code;
	}
};

if (import.meta.main) process.exit(await runMc(process.argv.slice(2)));
