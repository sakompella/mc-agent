import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Exit, must, out, run, waitFor, words } from "../mc/process.ts";
import { quote } from "../shell.ts";
import { bridgeUp, type Clients, command, die, get, given, joined, mcSh, nextFree, onHost, requireSet, secret, setFile, settingsIn, wakeServer } from "./sets.ts";

/** The first bridge port of a set clients.sh makes. */
export const FIRST_BRIDGE_PORT = 8800;

const SERVER_KEYS = /^MC_(SERVER_HOST|SERVER_PORT|RCON_PORT|RCON_PASSWORD|SERVER_DIR|SERVER_SSH|SERVER_ENV|BLUEMAP_PORT|MAX_PLAYERS)=/;

/** The keys a player's set takes from its host set: how its client on the Mac is reached. */
const HOST_KEYS = ["MC_CLIENT_PLATFORM", "MC_CLIENT_SSH", "MC_CLIENT_DIR", "MC_CLIENT_SYNC_DIR", "MC_TUNNEL_TARGET", "MC_CONTROL_LEASE_MS"];

const linesOf = (file: string, pattern: RegExp): ReadonlyArray<string> =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => pattern.test(line));

/** How a set whose client runs on a Mac reaches it: its ssh command line and the checkout there that tools/clients.sh copies files into. */
export const macOf = (file: string) => {
	const dir = get(file, "MC_CLIENT_DIR");

	return { ssh: get(file, "MC_CLIENT_SSH"), syncDir: get(file, "MC_CLIENT_SYNC_DIR") || dir };
};

const systemdRun = (clients: Clients, unit: string, properties: ReadonlyArray<string>, argv: ReadonlyArray<string>) =>
	must(["systemd-run", "--user", "-q", "--unit", unit, "--collect", ...properties.flatMap((property) => ["-p", property]), ...argv], { env: clients.env, stdout: "inherit" });

/** Starts the set's client with tools/mc.sh and waits for its bridge, then for its player on the server. */
export const startClient = async (clients: Clients, set: string, server: string, player: string): Promise<void> => {
	await must(mcSh(clients, set, "start-client"), { env: clients.env, stdout: "inherit" });

	if (!(await waitFor(180, `the bridge of ${set}`, () => bridgeUp(clients, set)))) throw new Exit(1);

	if (!(await waitFor(90, `${player} to join ${server}`, () => joined(clients, server, player)))) throw new Exit(1);
};

/** Makes SERVER_SET's game port reachable on HOST_SET's Mac. */
export const gameForward = async (clients: Clients, serverArg: string | undefined, hostArg: string | undefined): Promise<void> => {
	const server = given(serverArg, "SERVER_SET");
	const host = given(hostArg, "HOST_SET");
	const serverFile = requireSet(clients, server);
	const hostFile = requireSet(clients, host);
	const port = get(serverFile, "MC_SERVER_PORT");
	const serverHost = get(serverFile, "MC_SERVER_HOST");
	const ssh = get(hostFile, "MC_CLIENT_SSH");

	if (get(hostFile, "MC_TUNNEL_TARGET")) {
		// A Mac behind a Lima VM: a socket-proxy unit in the VM, which Lima forwards to the Mac.
		const socket = `[Unit]\nDescription=game port ${port} on loopback, forwarded to ${serverHost} over the tailnet\n[Socket]\nListenStream=127.0.0.1:${port}\n[Install]\nWantedBy=sockets.target\n`;
		const service = `[Unit]\nDescription=game port ${port} proxy to ${serverHost}\nRequires=lamo-game-${port}.socket\nAfter=lamo-game-${port}.socket\n[Service]\nExecStart=/usr/lib/systemd/systemd-socket-proxyd ${serverHost}:${port}\nMemoryMax=64M\nNice=10\n`;

		await onHost(clients, ssh, `mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/lamo-game-${port}.socket`, { stdin: Buffer.from(socket) });
		await onHost(clients, ssh, `cat > ~/.config/systemd/user/lamo-game-${port}.service`, { stdin: Buffer.from(service) });
		await onHost(clients, ssh, `systemctl --user daemon-reload && systemctl --user enable --now lamo-game-${port}.socket`);
	} else {
		// A Mac the server host reaches directly: its ssh forwards the port to the Mac's loopback.
		const [program = "ssh", ...options] = words(ssh);
		const forward = ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-R", `127.0.0.1:${port}:${serverHost}:${port}`];

		await systemdRun(clients, `lamo-game-${server}-${host}`, ["Restart=on-failure", "RestartSec=15"], [program, ...forward, ...options]);
	}

	out(`game port ${port} of ${server} forwarded to set ${host}'s Mac\n`);
};

/**
 * Makes player `player` of server set `server` with its client where set `host`'s is (RUNBOOK, "Many clients"). A player of its own server (`name` = `server`, from new-set)
 * has its settings file already.
 */
export const provision = async (clients: Clients, name: string, server: string, host: string, player = name): Promise<void> => {
	const hostFile = setFile(clients, host);
	const { ssh, syncDir } = macOf(hostFile);
	const ownServer = server === name;

	if (!ssh || get(hostFile, "MC_CLIENT_PLATFORM") !== "Darwin") throw die(`set ${host} does not run its client on a Mac over ssh`);

	const file = join(clients.sets, `${name}.env`);
	const tokenFile = join(clients.sets, `${name}.token`);
	const port = ownServer ? get(file, "MC_CLIENT_PORT") : String(nextFree(clients, "MC_CLIENT_PORT", FIRST_BRIDGE_PORT));

	if (!ownServer) await wakeServer(clients, server);

	if (!ownServer) writeFileSync(tokenFile, `${secret()}\n`, { mode: 0o600 });

	const macSettings = settingsIn(await onHost(clients, ssh, `cat ${quote(`${syncDir}/run/sets/${host}.env`)}`, { stdout: "pipe" }));
	const macToken = `${dirname(macSettings.get("MC_CLIENT_TOKEN_FILE") ?? "")}/${name}.token`;
	const serverFile = setFile(clients, server);
	const gamePort = get(serverFile, "MC_SERVER_PORT");
	const serverKeys = linesOf(serverFile, SERVER_KEYS).filter((line) => ownServer || !line.startsWith("MC_BLUEMAP_PORT="));

	const heading = ownServer
		? [`# set ${name} made by tools/clients.sh new-set`]
		: [`# player ${name} of set ${server}'s server (tools/clients.sh); its client runs where set ${host}'s does`, `MC_PLAYER_OF=${server}`];

	const hostKeys = HOST_KEYS.flatMap((key) => linesOf(hostFile, new RegExp(`^${key}=`)));
	const settings = [...heading, serverKeys.join("\n"), `MC_PLAYER=${player}`, `MC_CLIENT_PORT=${port}`, `MC_CLIENT_TOKEN_FILE=${tokenFile}`, ...hostKeys];
	const macFile = ["MC_SERVER_HOST=127.0.0.1", `MC_SERVER_PORT=${gamePort}`, `MC_PLAYER=${player}`, `MC_CLIENT_PORT=${port}`, `MC_CLIENT_TOKEN_FILE=${macToken}`];

	writeFileSync(file, settings.map((line) => `${line}\n`).join(""), { mode: 0o600 });
	await onHost(clients, ssh, `umask 077; mkdir -p ${quote(`${syncDir}/run/sets`)}; cat > ${quote(`${syncDir}/run/sets/${name}.token`)}`, { stdin: Bun.file(tokenFile) });
	await onHost(clients, ssh, `umask 077; cat > ${quote(`${syncDir}/run/sets/${name}.env`)}`, { stdin: Buffer.from(macFile.map((line) => `${line}\n`).join("")) });

	if (!ownServer) await command(clients, server, `whitelist add ${player}`);

	if ((await run([...words(ssh), `nc -z 127.0.0.1 ${gamePort}`], { env: clients.env, stdout: "ignore", stderr: "ignore" })).code !== 0) await gameForward(clients, server, host);

	await systemdRun(clients, `lamo-tunnel-${name}`, ["Restart=on-failure", "RestartSec=15"], [...clients.wrapper, ...mcSh(clients, name, "tunnel")]);
	await startClient(clients, name, server, player);
	out(`added ${name}: ${player}, player of ${server} on set ${host}'s Mac, bridge 127.0.0.1:${port}, token ${tokenFile} (server ${get(serverFile, "MC_SERVER_HOST")}:${gamePort})\n`);
};
