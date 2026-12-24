import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FIRST_BRIDGE_PORT, gameForward, macOf, provision, startClient } from "./clients/provision.ts";
import { bridgeUp, type Clients, clientsOf, command, die, get, given, lock, mcSh, nextFree, onHost, PLAYER_NAME, playedBy, requireSet, secret, setFile, setFiles, wakeServer } from "./clients/sets.ts";
import { chomp, type Environment, err, Exit, must, out, pipe, run, waitFor, words } from "./mc/process.ts";
import { join as joinWords, quote } from "./shell.ts";
import { CHECKOUT } from "./tool.ts";

const USAGE = `# Many clients on one server: one command adds, removes or lists a player's hidden client on a Mac (RUNBOOK.md, "Many clients").
# Usage: tools/clients.sh add NAME --server SET --host SET [--player P]   a player NAME (or P) on SET's server, its client on the Mac that set HOST uses
#        tools/clients.sh new-set NAME --host SET [--max-players N]   a new set: a server on the server host (own world, ports, RCON password) and its player's client on that Mac
#        tools/clients.sh remove NAME                          stop the client and tunnel and delete the player's files (a new-set's server and world too)
#        tools/clients.sh rename SET NAME                      the player of set SET (made by \`add\`) plays as NAME from now on: its client restarts under the new name
#        tools/clients.sh list                                 the players made by \`add\`
#        tools/clients.sh game-forward SERVER_SET HOST_SET     make SERVER_SET's game port reachable on HOST_SET's Mac (\`add\` checks and says when it is not)
#        tools/clients.sh sync HOST_SET                        copy this checkout's tools/mc.sh and tools/src to HOST_SET's Mac checkout
# NAME is the set's name and, for \`add\`, its player's too unless --player gives another; \`rename\` changes the player's later (3 to 16 letters, digits or _). The server set is where the world is; the host set is any
# set whose client runs on the Mac (it supplies the ssh command, checkout and tunnel target). Needs bun (or \`nix develop -c\`).`;

const NEW_SET = "made by tools/clients.sh new-set";

/** The `--option value` pairs after a command's NAME, of the options in `messages`, which say what each needs. */
const options = (args: ReadonlyArray<string>, messages: ReadonlyMap<string, string>): ReadonlyMap<string, string> => {
	const values = new Map<string, string>();

	for (let at = 0; at < args.length; at += 2) {
		const option = args[at] ?? "";
		const message = messages.get(option);

		if (message === undefined) throw die(`unknown option ${option}`);

		values.set(option, given(args[at + 1], message));
	}

	return values;
};

const stopClient = async (clients: Clients, set: string): Promise<void> => {
	if ((await run(mcSh(clients, set, "stop-client"), { env: clients.env })).code !== 0) err("stop-client failed; going on\n");
};

const add = async (clients: Clients, [name = "", ...args]: ReadonlyArray<string>): Promise<void> => {
	if (!PLAYER_NAME.test(name)) throw die("add NAME --server SET --host SET: NAME is 3 to 16 letters, digits or _");

	const chosen = options(
		args,
		new Map([
			["--server", "--server needs a set"],
			["--host", "--host needs a set"],
			["--player", "--player needs a name"],
		]),
	);

	const [server = "", host = "", player = name] = ["--server", "--host", "--player"].map((option) => chosen.get(option));

	if (!server || !host) throw die("add needs --server SET and --host SET");

	if (!PLAYER_NAME.test(player)) throw die("--player is 3 to 16 letters, digits or _");

	if (playedBy(clients, player)) throw die(`another set plays as ${player}`);

	if (server === name) throw die(`${name} cannot be a player of its own server; see new-set`);

	requireSet(clients, server);

	if (existsSync(join(clients.sets, `${name}.env`))) throw die(`set ${name} exists; remove it first`);

	requireSet(clients, host);
	await lock(clients);
	await provision(clients, name, server, host, player);
};

/** The player of a set made by `add` plays as `name` from now on: its client restarts under the new name. */
const rename = async (clients: Clients, [set = "", name = ""]: ReadonlyArray<string>): Promise<void> => {
	if (!PLAYER_NAME.test(name)) throw die("rename SET NAME: NAME is 3 to 16 letters, digits or _");

	const file = setFile(clients, set);

	if (!existsSync(file)) throw die(`no set ${set}`);

	const server = get(file, "MC_PLAYER_OF");

	if (!server) throw die(`${set} was not made by clients.sh add`);

	const old = get(file, "MC_PLAYER");

	if (old === name) throw die(`${set} already plays as ${name}`);

	if (playedBy(clients, name)) throw die(`another set plays as ${name}`);

	const { ssh, syncDir } = macOf(file);

	await lock(clients);
	await wakeServer(clients, server);
	await stopClient(clients, set);
	await command(clients, server, `kick ${old}`, true);
	await command(clients, server, `whitelist remove ${old}`, true);
	await command(clients, server, `whitelist add ${name}`);
	writeFileSync(file, readFileSync(file, "utf8").replace(/^MC_PLAYER=.*$/gm, `MC_PLAYER=${name}`));

	// The Mac's copy of the settings, and the client's game directory, which keeps its options and caches under the player's name.
	const settings = quote(`${syncDir}/run/sets/${set}.env`);
	const changed = quote(`${syncDir}/run/sets/${set}.env.new`);
	const [before, after] = [old, name].map((player) => quote(`${syncDir}/run/client/${player}`));

	await onHost(
		clients,
		ssh,
		`umask 077; sed 's/^MC_PLAYER=.*/MC_PLAYER=${name}/' ${settings} > ${changed} && mv ${changed} ${settings} && { [[ -e ${after} || ! -e ${before} ]] || mv ${before} ${after}; }`,
	);
	await startClient(clients, set, server, name);
	out(`renamed: set ${set} plays as ${name} on ${server} (was ${old})\n`);
};

/** A new set: its own server on this host, with its own world, ports and RCON password, and its player's client where set `--host`'s is. */
const newSet = async (clients: Clients, [name = "", ...args]: ReadonlyArray<string>): Promise<void> => {
	if (!PLAYER_NAME.test(name)) throw die("new-set NAME --host SET: NAME is 3 to 16 letters, digits or _");

	const chosen = options(
		args,
		new Map([
			["--host", "--host needs a set"],
			["--max-players", "--max-players needs a number"],
		]),
	);

	const host = chosen.get("--host") ?? "";

	if (!host) throw die("new-set needs --host SET");

	const file = join(clients.sets, `${name}.env`);

	if (existsSync(file)) throw die(`set ${name} exists; remove it first`);

	requireSet(clients, host);
	await lock(clients);

	const settings = [
		`# set ${name} ${NEW_SET}: its own server on this host, its player's client where set ${host}'s is`,
		`MC_SERVER_HOST=${get(setFile(clients, host), "MC_SERVER_HOST")}`,
		`MC_SERVER_PORT=${nextFree(clients, "MC_SERVER_PORT", 25_572)}`,
		`MC_RCON_PORT=${nextFree(clients, "MC_RCON_PORT", 25_582)}`,
		`MC_BLUEMAP_PORT=${nextFree(clients, "MC_BLUEMAP_PORT", 8107)}`,
		`MC_RCON_PASSWORD=${secret()}`,
		`MC_SERVER_DIR=${clients.home}/lamo/server-${name}`,
		`MC_MAX_PLAYERS=${chosen.get("--max-players") ?? "8"}`,
		`MC_PLAYER=${name}`,
		`MC_CLIENT_PORT=${nextFree(clients, "MC_CLIENT_PORT", FIRST_BRIDGE_PORT)}`,
		`MC_CLIENT_TOKEN_FILE=${join(clients.sets, `${name}.token`)}`,
	];

	writeFileSync(file, settings.map((line) => `${line}\n`).join(""), { mode: 0o600 });
	writeFileSync(join(clients.sets, `${name}.token`), `${secret()}\n`, { mode: 0o600 });
	await must(mcSh(clients, name, "sync-server"), { env: clients.env, stdout: "ignore" });

	const unit = ["--unit", `lamo-server-${name}`, "--collect", "-p", "Nice=10", "-p", "CPUWeight=50"];

	await must(["systemd-run", "--user", "-q", ...unit, ...clients.wrapper, ...mcSh(clients, name, "run-server")], { env: clients.env, stdout: "inherit" });

	const serverUp = async (): Promise<boolean> => (await run(mcSh(clients, name, "wait-server"), { env: clients.env })).code === 0;

	if (!(await waitFor(240, `the server of ${name}`, serverUp))) throw new Exit(1);

	await provision(clients, name, name, host);
};

const systemctl = (clients: Clients, ...args: ReadonlyArray<string>) => run(["systemctl", "--user", ...args], { env: clients.env, stdout: "pipe", stderr: "ignore" });

/** Stops the client and tunnel of set `name` and deletes its player's files; for a set made by new-set, its server and world too. */
const remove = async (clients: Clients, [name = ""]: ReadonlyArray<string>): Promise<void> => {
	const file = setFile(clients, name);

	if (!existsSync(file)) throw die(`no set ${name}`);

	const server = get(file, "MC_PLAYER_OF");
	const player = get(file, "MC_PLAYER");

	if (!server && !readFileSync(file, "utf8").includes(NEW_SET)) throw die(`${name} was not made by clients.sh`);

	const { ssh, syncDir } = macOf(file);

	// A server that does not start keeps the player in its whitelist; its files go all the same.
	if (server) await run(mcSh(clients, server, "wake"), { env: clients.env });

	await stopClient(clients, name);
	await systemctl(clients, "stop", `lamo-tunnel-${name}.service`);

	if (server) {
		await command(clients, server, `kick ${player}`, true);
		await command(clients, server, `whitelist remove ${player}`, true);
	} else {
		// Its own server: stop it, then delete its world (the directory it made, server-NAME, and no other).
		await systemctl(clients, "stop", `lamo-server-${name}.service`, `lamo-game-${name}-*.service`);

		if (get(file, "MC_TUNNEL_TARGET")) {
			// The VM's socket-proxy units for the game port (game-forward).
			const port = get(file, "MC_SERVER_PORT");
			const units = `~/.config/systemd/user/lamo-game-${port}`;

			await run([...words(ssh), `systemctl --user disable --now lamo-game-${port}.socket lamo-game-${port}.service; rm -f ${units}.socket ${units}.service`], {
				env: clients.env,
				stdout: "ignore",
				stderr: "ignore",
			});
		}

		const world = get(file, "MC_SERVER_DIR");

		if (world === `${clients.home}/lamo/server-${name}` && existsSync(world)) {
			// A wake after an idle stop started it outside the unit stopped above.
			await must([join(clients.root, "server", "run.sh"), "stop"], { env: { ...clients.env, SERVER_DIR: join(world, "server") }, stdout: "ignore" });
			rmSync(world, { recursive: true, force: true });
		}
	}

	const files = [`run/client/${player}`, `run/sets/${name}.env`, `run/sets/${name}.token`, `run/launchd/dev.lamo.mc.${name}.client.plist`];

	await onHost(clients, ssh, joinWords(["rm", "-rf", ...files.map((path) => `${syncDir}/${path}`)]));
	rmSync(file, { force: true });
	rmSync(join(clients.sets, `${name}.token`), { force: true });
	out(`removed ${name}\n`);
};

/** The sets made by `add` and new-set, with their player, server, bridge port, tunnel unit and whether the client's bridge answers. */
const list = async (clients: Clients): Promise<void> => {
	for (const file of setFiles(clients)) {
		const name = basename(file, ".env");
		const text = readFileSync(file, "utf8");

		if (!/^MC_PLAYER_OF=/m.test(text) && !text.includes(NEW_SET)) continue;

		const tunnel = chomp((await systemctl(clients, "is-active", `lamo-tunnel-${name}.service`)).stdout);
		const client = (await bridgeUp(clients, name)) ? "up" : "down";

		out(`${name} player=${get(file, "MC_PLAYER")} server=${get(file, "MC_PLAYER_OF")} bridge=${get(file, "MC_CLIENT_PORT")} tunnel=${tunnel} client=${client}\n`);
	}
};

/** Copies this checkout's tools/mc.sh and tools/src to the Mac checkout of set `host`. */
const sync = async (clients: Clients, [hostArg]: ReadonlyArray<string>): Promise<void> => {
	const host = given(hostArg, "HOST_SET");
	const { ssh, syncDir } = macOf(requireSet(clients, host));
	const tracked = await must(["git", "-C", clients.root, "ls-files", "-z", "tools/mc.sh", "tools/src"], { env: clients.env });

	await pipe(["tar", "-C", clients.root, "-cf", "-", "--null", "-T", "-"], [...words(ssh), `tar -xf - -C ${quote(syncDir)}`], { env: clients.env, stdin: Buffer.from(tracked) });
	out(`tools/mc.sh and tools/src copied to set ${host}'s Mac checkout\n`);
};

type Verb = (clients: Clients, args: ReadonlyArray<string>) => Promise<void>;

const VERBS: ReadonlyMap<string, Verb> = new Map<string, Verb>([
	["add", add],
	["new-set", newSet],
	["remove", remove],
	["rename", rename],
	["list", list],
	["game-forward", (clients, [server, host]) => gameForward(clients, server, host)],
	["sync", sync],
]);

/** tools/clients.sh: many clients on one server (RUNBOOK.md, "Many clients"). Its value is the exit code. */
export const runClients = async (argv: ReadonlyArray<string>, env: Environment = process.env, root: string = CHECKOUT): Promise<number> => {
	const [verb = "", ...args] = argv;
	const command = VERBS.get(verb);

	if (command === undefined) {
		err(`${USAGE}\n`);

		return 2;
	}

	try {
		await command(clientsOf(root, env), args);

		return 0;
	} catch (failure) {
		if (!(failure instanceof Exit)) throw failure;

		if (failure.message !== "") err(`${failure.message}\n`);

		return failure.code;
	}
};

if (import.meta.main) process.exit(await runClients(process.argv.slice(2)));
