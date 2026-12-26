import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, executable, RECORDING, run } from "./fake-host.ts";
import { bridgeServer, rconServer, removeCheckouts, scratchDirectory, spawn, withTools } from "./mc-sh-checkout.ts";

afterEach(removeCheckouts);

/** The ssh of a Mac: it records each command, answers `cat` of the host set's settings, keeps what it is sent, and says the game port is reachable unless NC_CODE says otherwise. */
const FAKE_SSH = `${RECORDING}here=$(dirname "$CALLS")
for command; do :; done
case "$*" in
  *"cat /mac/checkout/run/sets/mac.env") printf 'MC_SERVER_HOST=127.0.0.1\\nMC_CLIENT_TOKEN_FILE=/mac/checkout/run/sets/mac.token\\n' ;;
  *"cat > "*) { echo "== $command"; cat; } >> "$here/sent.log" ;;
  *"nc -z"*) exit "\${NC_CODE:-0}" ;;
  *"tar -xf -"*) mkdir -p "$here/mac" && tar -xf - -C "$here/mac" ;;
esac
`;

/** tools/mc.sh of the checkout: it records its arguments, and sync-server fails when SYNC_CODE says so. */
const FAKE_MC_SH = `#!/bin/sh
echo "mc.sh $*" >> "$CALLS"
case "$3" in sync-server) exit "\${SYNC_CODE:-0}" ;; esac
`;

const SERVER_SET = (rconPort: number): string => `MC_SERVER_HOST=127.0.0.1
MC_SERVER_PORT=25570
MC_RCON_PORT=${rconPort}
MC_BLUEMAP_PORT=8101
MC_SERVER_DIR=/srv/lamo
MC_PLAYER=lamo_srv
MC_CLIENT_PORT=8766
MC_CLIENT_TOKEN_FILE=/srv/token
`;

const HOST_SET = `MC_SERVER_HOST=100.1.2.3
MC_PLAYER=lamo_mac
MC_CLIENT_PLATFORM=Darwin
MC_CLIENT_SSH="ssh -i /k mac"
MC_CLIENT_DIR=/mac/checkout
MC_CLIENT_PORT=8771
MC_CLIENT_TOKEN_FILE=/mac/token
MC_CONTROL_LEASE_MS=2000
`;

/** A bridge that answers /health, on the lowest port from 8800 that nothing else holds; a set file marks the ports below it as taken, so it is the port `add` chooses. */
const nextBridge = (sets: string) => {
	for (let port = 8800; ; port += 1) {
		try {
			const bridge = bridgeServer('{"ok":true}', port);

			writeFileSync(join(sets, "taken.env"), Array.from({ length: port - 8800 }, (_, at) => `MC_CLIENT_PORT=${8800 + at}\n`).join(""));

			return bridge;
		} catch {
			continue;
		}
	}
};

/** A checkout on a server host with set srv (its server, RCON a fake server) and set mac (a client on a Mac over ssh). */
const serverHost = async () => {
	const directory = scratchDirectory();
	const root = join(directory, "checkout");
	const sets = join(root, "run", "sets");
	const calls = join(directory, "calls.log");
	const bin = join(directory, "bin");
	const players: Array<string> = [];

	writeFileSync(calls, "");
	withTools(root);
	executable(join(root, "tools", "mc.sh"), FAKE_MC_SH);
	mkdirSync(sets, { recursive: true });

	const rcon = await rconServer(root, (command) => (command === "list" ? `There are ${players.length} of a max of 20 players online: ${players.join(", ")}` : `done: ${command}`));

	writeFileSync(join(sets, "srv.env"), SERVER_SET(rcon.port));
	writeFileSync(join(sets, "mac.env"), HOST_SET);
	executable(join(bin, "ssh"), FAKE_SSH);
	executable(join(bin, "flock"), `${RECORDING}shift\nexec "$@"\n`);

	for (const tool of ["systemd-run", "systemctl"]) executable(join(bin, tool), `${RECORDING}case "$2" in is-active) echo active ;; esac\n`);

	const clients = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
		spawn(["bash", join(root, "tools", "clients.sh"), ...args], { ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory, ...extra });

	const recorded = (): ReadonlyArray<string> =>
		readFileSync(calls, "utf8")
			.split("\n")
			.filter((line) => line !== "");

	const sent = (): string => (existsSync(join(directory, "sent.log")) ? readFileSync(join(directory, "sent.log"), "utf8") : "");
	const settings = (name: string): string => readFileSync(join(sets, `${name}.env`), "utf8");

	return { directory, root, sets, rcon, players, clients, recorded, sent, settings };
};

test("without a command it prints its usage and exits 2", async () => {
	const host = await serverHost();
	const usage = await host.clients([]);

	expect(usage.code).toBe(2);
	expect(usage.stderr).toStartWith("# Many clients on one server");
	expect(usage.stderr).toContain("tools/clients.sh add NAME --server SET --host SET [--player P]");
	expect((await host.clients(["frobnicate"])).code).toBe(2);
});

test("add refuses a bad name, option or set before it touches anything", async () => {
	const host = await serverHost();

	writeFileSync(join(host.sets, "taken_p.env"), "MC_PLAYER=lamo_taken\nMC_PLAYER_OF=srv\n");

	const refusals: ReadonlyArray<readonly [ReadonlyArray<string>, number, string]> = [
		[["add", "ab", "--server", "srv", "--host", "mac"], 2, "add NAME --server SET --host SET: NAME is 3 to 16 letters, digits or _"],
		[["add", "lamo_p", "--server", "srv", "--host", "mac", "--port", "1"], 2, "unknown option --port"],
		[["add", "lamo_p", "--host", "mac", "--server"], 1, "--server needs a set"],
		[["add", "lamo_p", "--server", "srv"], 2, "add needs --server SET and --host SET"],
		[["add", "lamo_p", "--server", "srv", "--host", "mac", "--player", "a-b"], 2, "--player is 3 to 16 letters, digits or _"],
		[["add", "lamo_p", "--server", "srv", "--host", "mac", "--player", "lamo_taken"], 2, "another set plays as lamo_taken"],
		[["add", "srv", "--server", "srv", "--host", "mac", "--player", "lamo_p"], 2, "srv cannot be a player of its own server; see new-set"],
		[["add", "lamo_p", "--server", "nope", "--host", "mac"], 2, `set nope has no settings file ${host.sets}/nope.env`],
		[["add", "lamo_p", "--server", "../x", "--host", "mac"], 2, "not a set name: ../x"],
		[["add", "mac", "--server", "srv", "--host", "mac", "--player", "lamo_p"], 2, "set mac exists; remove it first"],
		[["add", "lamo_p", "--server", "srv", "--host", "nope"], 2, `set nope has no settings file ${host.sets}/nope.env`],
	];

	for (const [args, code, message] of refusals) {
		const result = await host.clients(args);

		expect([args, result.code, result.stderr]).toEqual([args, code, `clients.sh: ${message}\n`]);
	}

	expect(host.recorded()).toEqual([]);
}, 30_000);

test("add makes a player of the server set with its client on the host set's Mac, its bridge port the lowest free one", async () => {
	const host = await serverHost();
	const bridge = nextBridge(host.sets);

	host.players.push("lamo_p");

	const added = await host.clients(["add", "lamo_p", "--server", "srv", "--host", "mac"]);
	const token = join(host.sets, "lamo_p.token");

	expect(added.code).toBe(0);
	expect(added.stdout).toBe(`added lamo_p: lamo_p, player of srv on set mac's Mac, bridge 127.0.0.1:${bridge.port}, token ${token} (server 127.0.0.1:25570)\n`);
	expect(host.settings("lamo_p")).toBe(
		[
			"# player lamo_p of set srv's server (tools/clients.sh); its client runs where set mac's does",
			"MC_PLAYER_OF=srv",
			"MC_SERVER_HOST=127.0.0.1",
			"MC_SERVER_PORT=25570",
			`MC_RCON_PORT=${host.rcon.port}`,
			"MC_SERVER_DIR=/srv/lamo",
			"MC_PLAYER=lamo_p",
			`MC_CLIENT_PORT=${bridge.port}`,
			`MC_CLIENT_TOKEN_FILE=${token}`,
			"MC_CLIENT_PLATFORM=Darwin",
			'MC_CLIENT_SSH="ssh -i /k mac"',
			"MC_CLIENT_DIR=/mac/checkout",
			"MC_CONTROL_LEASE_MS=2000",
			"",
		].join("\n"),
	);
	expect(statSync(token).mode & 0o777).toBe(0o600);
	expect(host.sent()).toBe(
		[
			"== umask 077; mkdir -p /mac/checkout/run/sets; cat > /mac/checkout/run/sets/lamo_p.token",
			readFileSync(token, "utf8").trimEnd(),
			"== umask 077; cat > /mac/checkout/run/sets/lamo_p.env",
			"MC_SERVER_HOST=127.0.0.1",
			"MC_SERVER_PORT=25570",
			"MC_PLAYER=lamo_p",
			`MC_CLIENT_PORT=${bridge.port}`,
			"MC_CLIENT_TOKEN_FILE=/mac/checkout/run/sets/lamo_p.token",
			"",
		].join("\n"),
	);
	expect(host.rcon.commands).toEqual(["whitelist add lamo_p", "list"]);
	expect(bridge.requests).toEqual([{ path: "/health", authorization: `Bearer ${readFileSync(token, "utf8").trim()}` }]);
	expect(host.recorded()).toEqual([
		`flock ${host.root}/run/clients.lock sh -c echo locked && exec cat`,
		"mc.sh --set srv wake",
		"ssh -i /k mac cat /mac/checkout/run/sets/mac.env",
		"ssh -i /k mac umask 077; mkdir -p /mac/checkout/run/sets; cat > /mac/checkout/run/sets/lamo_p.token",
		"ssh -i /k mac umask 077; cat > /mac/checkout/run/sets/lamo_p.env",
		"ssh -i /k mac nc -z 127.0.0.1 25570",
		`systemd-run --user -q --unit lamo-tunnel-lamo_p --collect -p Restart=on-failure -p RestartSec=15 ${host.root}/tools/mc.sh --set lamo_p tunnel`,
		"mc.sh --set lamo_p start-client",
	]);
});

test("add with --player plays under that name, and forwards the game port over ssh when the Mac cannot reach it", async () => {
	const host = await serverHost();

	nextBridge(host.sets);
	host.players.push("Steve_2");

	const added = await host.clients(["add", "lamo_p", "--server", "srv", "--host", "mac", "--player", "Steve_2"], { NC_CODE: "1" });

	expect(added.code).toBe(0);
	expect(host.settings("lamo_p")).toContain("MC_PLAYER=Steve_2\n");
	expect(host.rcon.commands[0]).toBe("whitelist add Steve_2");
	expect(host.recorded()).toContain(
		"systemd-run --user -q --unit lamo-game-srv-mac --collect -p Restart=on-failure -p RestartSec=15 ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -R 127.0.0.1:25570:127.0.0.1:25570 -i /k mac",
	);
	expect(added.stdout).toContain("game port 25570 of srv forwarded to set mac's Mac\n");
});

test("add refuses a host set whose client is not on a Mac over ssh", async () => {
	const host = await serverHost();

	writeFileSync(join(host.sets, "linux.env"), 'MC_CLIENT_SSH="ssh box"\nMC_CLIENT_DIR=/box\n');

	const added = await host.clients(["add", "lamo_p", "--server", "srv", "--host", "linux"]);

	expect([added.code, added.stderr]).toEqual([2, "clients.sh: set linux does not run its client on a Mac over ssh\n"]);
	expect(existsSync(join(host.sets, "lamo_p.env"))).toBe(false);
});

test("game-forward to a Mac behind a VM installs a socket proxy for the game port in the VM", async () => {
	const host = await serverHost();

	writeFileSync(join(host.sets, "mac.env"), `${HOST_SET}MC_TUNNEL_TARGET=host.lima.internal\n`);

	const forwarded = await host.clients(["game-forward", "srv", "mac"]);

	expect(forwarded.code).toBe(0);
	expect(host.sent()).toContain(
		"== mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/lamo-game-25570.socket\n[Unit]\nDescription=game port 25570 on loopback, forwarded to 127.0.0.1 over the tailnet\n[Socket]\nListenStream=127.0.0.1:25570\n[Install]\nWantedBy=sockets.target\n",
	);
	expect(host.sent()).toContain("ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:25570\nMemoryMax=64M\nNice=10\n");
	expect(host.recorded()).toContain("ssh -i /k mac systemctl --user daemon-reload && systemctl --user enable --now lamo-game-25570.socket");
	expect((await host.clients(["game-forward", "srv"])).code).toBe(1);
});

/** A set made by `add`: player lamo_p of srv, its bridge the given one. */
const added = (host: Awaited<ReturnType<typeof serverHost>>, port: number): void => {
	writeFileSync(join(host.sets, "lamo_p.token"), "the-token\n");
	writeFileSync(
		join(host.sets, "lamo_p.env"),
		`# player lamo_p of set srv's server (tools/clients.sh)\nMC_PLAYER_OF=srv\nMC_SERVER_HOST=127.0.0.1\nMC_RCON_PORT=${host.rcon.port}\nMC_PLAYER=lamo_p\nMC_CLIENT_PORT=${port}\nMC_CLIENT_TOKEN_FILE=${host.sets}/lamo_p.token\nMC_CLIENT_SSH="ssh mac"\nMC_CLIENT_DIR=/mac/checkout\nMC_CLIENT_SYNC_DIR=/mac/sync\n`,
	);
};

test("rename plays a set made by add under a new name: the server's whitelist, both copies of its settings and its client follow", async () => {
	const host = await serverHost();
	const bridge = bridgeServer('{"ok":true}');

	added(host, bridge.port);
	host.players.push("lamo_q");

	const renamed = await host.clients(["rename", "lamo_p", "lamo_q"]);

	expect(renamed.code).toBe(0);
	expect(renamed.stdout).toBe("renamed: set lamo_p plays as lamo_q on srv (was lamo_p)\n");
	expect(host.settings("lamo_p")).toContain("\nMC_PLAYER=lamo_q\n");
	expect(host.settings("lamo_p")).not.toContain("MC_PLAYER=lamo_p");
	expect(host.rcon.commands).toEqual(["kick lamo_p", "whitelist remove lamo_p", "whitelist add lamo_q", "list"]);
	expect(host.recorded().filter((call) => call.startsWith("mc.sh") || call.startsWith("ssh"))).toEqual([
		"mc.sh --set srv wake",
		"mc.sh --set lamo_p stop-client",
		"ssh mac umask 077; sed 's/^MC_PLAYER=.*/MC_PLAYER=lamo_q/' /mac/sync/run/sets/lamo_p.env > /mac/sync/run/sets/lamo_p.env.new && mv /mac/sync/run/sets/lamo_p.env.new /mac/sync/run/sets/lamo_p.env && { [[ -e /mac/sync/run/client/lamo_q || ! -e /mac/sync/run/client/lamo_p ]] || mv /mac/sync/run/client/lamo_p /mac/sync/run/client/lamo_q; }",
		"mc.sh --set lamo_p start-client",
	]);
});

test("rename refuses a set it did not make, the name it has, and a name another set plays as", async () => {
	const host = await serverHost();

	added(host, 8800);

	for (const [args, message] of [
		[["rename", "lamo_p", "x"], "rename SET NAME: NAME is 3 to 16 letters, digits or _"],
		[["rename", "nope", "lamo_q"], "no set nope"],
		[["rename", "mac", "lamo_q"], "mac was not made by clients.sh add"],
		[["rename", "lamo_p", "lamo_p"], "lamo_p already plays as lamo_p"],
		[["rename", "lamo_p", "lamo_mac"], "another set plays as lamo_mac"],
	] as const) {
		const result = await host.clients(args);

		expect([result.code, result.stderr]).toEqual([2, `clients.sh: ${message}\n`]);
	}

	expect(host.recorded()).toEqual([]);
}, 30_000);

test("remove of a set made by add stops its client and tunnel, takes it off the server and deletes its files here and on the Mac", async () => {
	const host = await serverHost();

	added(host, 8800);

	const removed = await host.clients(["remove", "lamo_p"]);

	expect([removed.code, removed.stdout]).toEqual([0, "removed lamo_p\n"]);
	expect(host.rcon.commands).toEqual(["kick lamo_p", "whitelist remove lamo_p"]);
	expect(host.recorded()).toEqual([
		"mc.sh --set srv wake",
		"mc.sh --set lamo_p stop-client",
		"systemctl --user stop lamo-tunnel-lamo_p.service",
		"ssh mac rm -rf /mac/sync/run/client/lamo_p /mac/sync/run/sets/lamo_p.env /mac/sync/run/sets/lamo_p.token /mac/sync/run/launchd/dev.lamo.mc.lamo_p.client.plist",
	]);
	expect([existsSync(join(host.sets, "lamo_p.env")), existsSync(join(host.sets, "lamo_p.token"))]).toEqual([false, false]);
	expect((await host.clients(["remove", "mac"])).stderr).toBe("clients.sh: mac was not made by clients.sh\n");
});

test("a Mac checkout whose path has a blank reaches the Mac's shell as one word in every command", async () => {
	const host = await serverHost();

	run(["sh", "-c", "git init -q && git add tools/mc.sh tools/src"], cleanEnvironment(), host.root);
	added(host, bridgeServer('{"ok":true}').port);
	host.players.push("lamo_q");
	writeFileSync(join(host.sets, "lamo_p.env"), host.settings("lamo_p").replace("/mac/sync", "'/mac/my sync'"));
	expect((await host.clients(["rename", "lamo_p", "lamo_q"])).code).toBe(0);
	expect((await host.clients(["sync", "lamo_p"])).code).toBe(0);
	expect((await host.clients(["remove", "lamo_p"])).code).toBe(0);
	const paths = host.recorded().filter((line) => line.includes("my sync"));

	expect(paths).toHaveLength(3);

	for (const line of paths) expect(line.replaceAll(/'\/mac\/my sync[^' ]*'/g, "")).not.toContain("my sync");
}, 30_000);

test("remove of a player goes on when its server does not start", async () => {
	const host = await serverHost();

	added(host, 8800);
	executable(join(host.root, "tools", "mc.sh"), `#!/bin/sh\ncase "$3" in wake) exit 1 ;; esac\n`);

	expect((await host.clients(["remove", "lamo_p"])).code).toBe(0);
	expect(existsSync(join(host.sets, "lamo_p.env"))).toBe(false);
});

test("remove of a set made by new-set stops its server and deletes the world it made, and no other directory", async () => {
	const host = await serverHost();
	const world = join(host.directory, "lamo", "server-lamo_n");

	mkdirSync(world, { recursive: true });
	executable(join(host.root, "server", "run.sh"), `${RECORDING}echo "of $SERVER_DIR" >> "$CALLS"\n`);

	for (const [name, dir] of [
		["lamo_n", world],
		["lamo_o", host.root],
	] as const) {
		writeFileSync(
			join(host.sets, `${name}.env`),
			`# set ${name} made by tools/clients.sh new-set\nMC_SERVER_PORT=25572\nMC_SERVER_DIR=${dir}\nMC_PLAYER=${name}\nMC_CLIENT_SSH="ssh mac"\nMC_CLIENT_DIR=/mac/checkout\nMC_TUNNEL_TARGET=host.lima.internal\n`,
		);
		expect((await host.clients(["remove", name])).code).toBe(0);
	}

	expect(existsSync(world)).toBe(false);
	expect(host.recorded().filter((call) => call.startsWith("run.sh") || call.startsWith("of "))).toEqual(["run.sh stop", `of ${world}/server`]);
	expect(existsSync(host.root)).toBe(true);
	expect(host.recorded()).toContain("systemctl --user stop lamo-server-lamo_n.service lamo-game-lamo_n-*.service");
	expect(host.recorded()).toContain(
		"ssh mac systemctl --user disable --now lamo-game-25572.socket lamo-game-25572.service; rm -f ~/.config/systemd/user/lamo-game-25572.socket ~/.config/systemd/user/lamo-game-25572.service",
	);
	expect(host.rcon.commands).toEqual([]);
});

test("list shows the sets made by add and new-set with their tunnel and whether their bridge answers", async () => {
	const host = await serverHost();
	const bridge = bridgeServer('{"ok":true}');
	const gone = bridgeServer('{"ok":true}');

	await gone.stop();
	added(host, bridge.port);
	writeFileSync(join(host.sets, "lamo_n.env"), `# set lamo_n made by tools/clients.sh new-set\nMC_PLAYER=lamo_n\nMC_CLIENT_PORT=${gone.port}\nMC_CLIENT_TOKEN_FILE=/missing\n`);

	const listed = await host.clients(["list"]);

	expect(listed.stdout).toBe(`lamo_n player=lamo_n server= bridge=${gone.port} tunnel=active client=down\nlamo_p player=lamo_p server=srv bridge=${bridge.port} tunnel=active client=up\n`);
});

test("new-set gives its server the next free ports, a password and a token of its own, then builds that server", async () => {
	const host = await serverHost();

	writeFileSync(join(host.sets, "old.env"), 'MC_SERVER_PORT=25572\nMC_RCON_PORT=25582\nMC_CLIENT_PORT="8800"\n');

	const made = await host.clients(["new-set", "lamo_n", "--host", "mac", "--max-players", "12"], { SYNC_CODE: "3" });
	const settings = host.settings("lamo_n");

	expect(made.code).toBe(3);
	expect(settings).toStartWith("# set lamo_n made by tools/clients.sh new-set: its own server on this host, its player's client where set mac's is\nMC_SERVER_HOST=100.1.2.3\n");
	expect(settings).toContain(`MC_SERVER_PORT=25573\nMC_RCON_PORT=25583\nMC_BLUEMAP_PORT=8107\nMC_RCON_PASSWORD=`);
	expect(settings).toContain(`MC_SERVER_DIR=${host.directory}/lamo/server-lamo_n\nMC_MAX_PLAYERS=12\nMC_PLAYER=lamo_n\nMC_CLIENT_PORT=8801\nMC_CLIENT_TOKEN_FILE=${host.sets}/lamo_n.token\n`);
	expect(/MC_RCON_PASSWORD=[\w-]{43}\n/.test(settings)).toBe(true);
	expect(statSync(join(host.sets, "lamo_n.env")).mode & 0o777).toBe(0o600);
	expect(readFileSync(join(host.sets, "lamo_n.token"), "utf8")).toMatch(/^[\w-]{43}\n$/);
	expect(host.recorded()).toEqual([`flock ${host.root}/run/clients.lock sh -c echo locked && exec cat`, "mc.sh --set lamo_n sync-server"]);
	expect((await host.clients(["new-set", "lamo_n", "--host", "mac"])).stderr).toBe("clients.sh: set lamo_n exists; remove it first\n");
	expect((await host.clients(["new-set", "lamo_m"])).stderr).toBe("clients.sh: new-set needs --host SET\n");
});

test("sync copies the tracked tools/mc.sh and tools/src of this checkout into the Mac checkout", async () => {
	const host = await serverHost();

	run(["sh", "-c", "git init -q && git add tools/mc.sh tools/src"], cleanEnvironment(), host.root);

	const synced = await host.clients(["sync", "mac"]);

	expect([synced.code, synced.stdout]).toEqual([0, "tools/mc.sh and tools/src copied to set mac's Mac checkout\n"]);
	expect(host.recorded()).toEqual(["ssh -i /k mac tar -xf - -C /mac/checkout"]);
	expect(readFileSync(join(host.directory, "mac", "tools", "src", "clients.ts"), "utf8")).toBe(readFileSync(join(host.root, "tools", "src", "clients.ts"), "utf8"));
	expect(existsSync(join(host.directory, "mac", "tools", "clients.sh"))).toBe(false);
});
