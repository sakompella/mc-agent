import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, executable, RECORDING, run, type Environment } from "./fake-host.ts";

const MC_SH = join(import.meta.dir, "..", "mc.sh");

const UID = process.getuid?.() ?? 0;

const FAKE_RUN_SH = `${RECORDING}echo "SERVER_DIR=$SERVER_DIR" >> "$CALLS"\necho "running pid 4242"\n`;

const scratch: Array<string> = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A temporary checkout holding tools/mc.sh, its run/site.env and a fake server/run.sh, a separate server directory, and fake launchctl, curl, ssh and pkill (a real pkill would end the live game). */
const checkout = (siteEnv: string) => {
	const directory = mkdtempSync(join(tmpdir(), "mc-sh-"));

	scratch.push(directory);

	const root = join(directory, "checkout");
	const serverDir = join(directory, "elsewhere");
	const calls = join(directory, "calls.log");
	const bin = join(directory, "bin");

	writeFileSync(calls, "");
	mkdirSync(join(root, "tools"), { recursive: true });
	copyFileSync(MC_SH, join(root, "tools", "mc.sh"));
	mkdirSync(join(root, "client"));
	writeFileSync(join(root, "client", "player_name.txt"), "lamo\n");
	mkdirSync(join(root, "run"));
	writeFileSync(join(root, "run", "site.env"), siteEnv.replace("$SERVER_DIR", serverDir));
	executable(join(root, "server", "run.sh"), FAKE_RUN_SH);
	mkdirSync(join(serverDir, "server", "logs"), { recursive: true });
	writeFileSync(join(serverDir, "server", "logs", "console-paper.log"), "[Server thread/INFO]: Done (3.1s)!\n");

	for (const tool of ["launchctl", "curl", "ssh", "pkill"]) executable(join(bin, tool), RECORDING);

	const uname = (system: string): void => executable(join(bin, "uname"), `#!/bin/sh\necho ${system}\n`);

	uname("Darwin");

	const mc = (args: ReadonlyArray<string>, lamoSet?: string) => {
		const env: Environment = { ...cleanEnvironment(), PATH: `${bin}:${process.env["PATH"] ?? ""}`, CALLS: calls, HOME: directory };

		if (lamoSet !== undefined) env["LAMO_SET"] = lamoSet;

		return run(["bash", join(root, "tools", "mc.sh"), ...args], env);
	};

	const recorded = (): ReadonlyArray<string> =>
		readFileSync(calls, "utf8")
			.split("\n")
			.filter((line) => line !== "");

	const starting = (prefixes: ReadonlyArray<string>): ReadonlyArray<string> => recorded().filter((call) => prefixes.some((prefix) => call.startsWith(prefix)));

	return { directory, root, serverDir, calls, bin, uname, mc, recorded, starting };
};

const LOCAL = "MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=$SERVER_DIR\n";

test("with the server on this host, status asks the checkout's run.sh about the server directory", () => {
	const host = checkout(LOCAL);

	expect(host.mc(["status"]).stdout).toContain("== server (server/run.sh on this Mac)\n  running pid 4242");
	expect(host.recorded()).toContain("run.sh status");
	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.starting(["ssh"])).toEqual([]);
});

test("with the server on this host, down stops the checkout's run.sh and the server log is the console log run.sh writes", () => {
	const host = checkout(LOCAL);

	host.mc(["down"]);

	expect(host.recorded()).toContain("run.sh stop");
	expect(host.starting(["ssh"])).toEqual([]);
	expect(host.mc(["logs", "server"]).stdout).toContain("Done (3.1s)!");
});

test("a player of another set's server cannot start, stop or build that server", () => {
	const host = checkout(LOCAL);

	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_e2.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_PLAYER=lamo_e2\nMC_PLAYER_OF=lamo_e\n`);

	for (const verb of ["up", "down", "sync-server", "run-server"]) {
		const result = host.mc([verb], "lamo_e2");

		expect([verb, result.code, result.stderr]).toEqual([verb, 2, `set lamo_e2 is a player of lamo_e's server; run '${verb}' on set lamo_e\n`]);
	}

	expect(host.recorded()).toEqual([]);
	expect(host.mc(["status"], "lamo_e2").stdout).toContain("== server (server/run.sh on this Mac)");
});

test("MC_SERVER_SSH runs the server host's own copy of run.sh through ssh", () => {
	const host = checkout('MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=mc-server\n');

	expect(host.mc(["status"]).stdout).toContain("== server (server/run.sh over ssh)");
	host.mc(["down"]);

	expect(host.recorded()).toContain("ssh host bash mc-server/server/run.sh status");
	expect(host.recorded()).toContain("ssh host bash mc-server/server/run.sh stop");
	expect(host.recorded()).not.toContain("run.sh status");
});

test("every command on the server host sources MC_SERVER_ENV first", () => {
	const host = checkout('MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=lamo/server\nMC_SERVER_ENV=lamo/env.sh\n');

	host.mc(["status"]);
	host.mc(["logs", "server"]);
	const ssh = host.starting(["ssh"]);

	expect(ssh).toContain("ssh host . lamo/env.sh && bash lamo/server/server/run.sh status");
	expect(ssh.length).toBe(2);
	expect(ssh.every((call) => call.startsWith("ssh host . lamo/env.sh && "))).toBe(true);
});

/** The ssh hosts' answers: the server is up, and the client is stopped until its run.sh start has been called. */
const FAKE_SSH = `${RECORDING}started="$(dirname "$CALLS")/started"
case "$*" in
  *client/linux/run.sh\\ status*) [ -f "$started" ] ;;
  *client/linux/run.sh\\ start*) touch "$started" ;;
  *client/linux/run.sh\\ health*) echo '{"ok":true}' ;;
  *console-*) echo "[Server thread/INFO]: Done (1.0s)!" ;;
esac
`;

const CLIENT_HOST = `MC_SERVER_SSH="ssh serverhost"
MC_SERVER_DIR=lamo/server
MC_SERVER_HOST=100.1.2.3
MC_SERVER_PORT=25565
MC_CLIENT_SSH="ssh clienthost"
MC_CLIENT_DIR=lamo/mc
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=129
MC_CLIENT_PORT=8771
`;

const CLIENT_RUN_SH = "bash lamo/mc/client/linux/run.sh";

/** MC_CLIENT_SSH: the client is run.sh in the client host's checkout; RCON is a fake bun that says the player is online. */
const clientHost = () => {
	const host = checkout(CLIENT_HOST);

	executable(join(host.bin, "ssh"), FAKE_SSH);
	executable(join(host.bin, "bun"), "#!/bin/sh\necho 'There are 1 of a max of 20 players online: lamo'\n");

	return host;
};

test("with MC_CLIENT_SSH, up starts the client on its host with its set and server address, and launchd stays out of it", () => {
	const host = clientHost();
	const up = host.mc(["up"]);

	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} start --name lamo --port 8771 --node 129 --server 100.1.2.3:25565`);
	expect(host.starting(["launchctl", "pkill"])).toEqual([]);
	expect(up.stdout).toContain("up. bridge: 127.0.0.1:8771 on the client host (token: run/bridge-token there)");
	expect(up.stdout).not.toContain("8766");
});

test("with MC_CLIENT_SSH, up leaves a running client alone", () => {
	const host = clientHost();

	host.mc(["up"]);

	expect(host.mc(["up"]).stdout).toContain("client already running");
	expect(host.starting(["ssh clienthost"]).filter((call) => call.includes(" start ")).length).toBe(1);
});

test("with MC_CLIENT_SSH, down stops the client over ssh, never touches launchd or the guard, and succeeds when both stop", () => {
	const host = clientHost();

	expect(host.mc(["down"]).code).toBe(0);
	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} stop --name lamo --port 8771`);
	expect(host.recorded().filter((call) => call.startsWith("pkill") || call.includes("mc.client"))).toEqual([]);
});

test("down stops the server even when the client host is unreachable, and fails with ssh's code", () => {
	const host = clientHost();

	executable(join(host.bin, "ssh"), `${RECORDING}case "$1" in clienthost) exit 255 ;; esac\n`);
	const down = host.mc(["down"]);

	expect(host.recorded()).toContain("ssh serverhost bash lamo/server/server/run.sh stop");
	expect(down.stdout).toContain("down");
	expect(down.code).toBe(255);
});

test("with MC_CLIENT_SSH, status asks the client host and has no guard section, and the client log is read there", () => {
	const host = clientHost();
	const status = host.mc(["status"]).stdout;

	host.mc(["logs", "client"]);

	expect(status).toContain("== client (cage on the client host over ssh)");
	expect(status).not.toContain("== guard");
	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} health --name lamo --port 8771`);
	expect(host.recorded()).toContain("ssh clienthost . lamo/env.sh && tail -n 20 lamo/mc/run/client/lamo/client.log");
	expect(host.starting(["launchctl"])).toEqual([]);
});

const FAKE_CLIENT_RUN_SH = `#!/bin/sh
echo "client/linux/run.sh $*" >> "$CALLS"
started="$(dirname "$CALLS")/started"
case "$1" in
  status) [ -f "$started" ] ;;
  start) touch "$started" ;;
  stop) rm -f "$started" ;;
  health) echo '{"ok":true}' ;;
esac
`;

const SET_B = `MC_SERVER_HOST=100.1.2.3
MC_SERVER_PORT=25566
MC_RCON_PORT=25576
MC_SERVER_DIR=$SERVER_DIR
MC_PLAYER=lamo_b
MC_CLIENT_PORT=8767
MC_CLIENT_TOKEN_FILE="/t/lamo b.token"
MC_CLIENT_NODE=129
`;

const SET_B_TOKEN = "--token-file /t/lamo b.token";

/** --set NAME reads run/sets/NAME.env instead of run/site.env; here the server and the client are on this Linux host, and RCON is a fake bun that records its set. */
const namedSet = () => {
	const host = checkout("MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=/the/default/set\n");

	host.uname("Linux");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), SET_B.replace("$SERVER_DIR", host.serverDir));
	executable(join(host.root, "client", "linux", "run.sh"), FAKE_CLIENT_RUN_SH);
	executable(join(host.bin, "bun"), '#!/bin/sh\nshift\necho "rcon LAMO_SET=$LAMO_SET $*" >> "$CALLS"\necho "There are 1 of a max of 20 players online: lamo_b"\n');

	return host;
};

test("up of a named set starts its client with its player, port, token, node and server, and builds its own server directory", () => {
	const host = namedSet();
	const up = host.mc(["--set", "lamo_b", "up"]);

	expect(up.code).toBe(0);
	expect(host.recorded()).toContain(`client/linux/run.sh start --name lamo_b --port 8767 ${SET_B_TOKEN} --node 129 --server 100.1.2.3:25566`);
	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.recorded()).not.toContain("SERVER_DIR=/the/default/set/server");
	expect(host.starting(["launchctl", "pkill", "ssh"])).toEqual([]);
});

test("RCON reads the same named set and places its player", () => {
	const host = namedSet();

	host.mc(["--set", "lamo_b", "up"]);
	const rcon = host.starting(["rcon"]);

	expect(rcon.length).toBeGreaterThan(0);
	expect(rcon.every((call) => call.startsWith("rcon LAMO_SET=lamo_b "))).toBe(true);
	expect(rcon).toContain("rcon LAMO_SET=lamo_b tp lamo_b 900.5 77 101.5 0 5");
});

test("status of a named set asks its client and has no guard section", () => {
	const host = namedSet();
	const status = host.mc(["--set", "lamo_b", "status"]).stdout;

	expect(status).toContain("== client (cage on this host)");
	expect(status).not.toContain("== guard");
	expect(host.recorded()).toContain(`client/linux/run.sh health --name lamo_b --port 8767 ${SET_B_TOKEN}`);
});

test("a set without its file, or with a path for a name, stops before anything runs", () => {
	const host = namedSet();
	const missing = host.mc(["--set", "lamo_c", "status"]);

	expect([missing.code, host.mc(["--set", "../site", "status"]).code]).toEqual([2, 2]);
	expect(missing.stderr).toContain("run/sets/lamo_c.env");
	expect(host.recorded()).toEqual([]);
});

test("LAMO_SET picks the set as --set does, and --set wins over it", () => {
	const host = namedSet();
	const status = host.mc(["status"], "lamo_b").stdout;

	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.recorded()).toContain(`client/linux/run.sh health --name lamo_b --port 8767 ${SET_B_TOKEN}`);
	expect(status).toContain("100.1.2.3:25566");
	expect(host.recorded()).not.toContain("SERVER_DIR=/the/default/set/server");

	host.mc(["--set", "lamo", "status"], "lamo_b");

	expect(host.recorded()).toContain("SERVER_DIR=/the/default/set/server");
	expect(host.recorded()).toContain("client/linux/run.sh health --name lamo --port 8766");
});

test("restart-client stops and starts a named set's client on this host", () => {
	const host = namedSet();

	writeFileSync(join(host.directory, "started"), "");
	const restart = host.mc(["restart-client"], "lamo_b");

	expect(restart.code).toBe(0);
	expect(host.recorded()).toContain(`client/linux/run.sh stop --name lamo_b --port 8767 ${SET_B_TOKEN}`);
	expect(host.recorded()).toContain(`client/linux/run.sh start --name lamo_b --port 8767 ${SET_B_TOKEN} --node 129 --server 100.1.2.3:25566`);
	expect(host.starting(["launchctl", "pkill", "ssh"])).toEqual([]);
});

test("on a Linux host without MC_CLIENT_SSH the client is the checkout's client/linux/run.sh, with the token file of the settings", () => {
	const host = checkout(`${LOCAL}MC_CLIENT_TOKEN_FILE=/t/token\n`);

	host.uname("Linux");
	executable(join(host.root, "client", "linux", "run.sh"), FAKE_CLIENT_RUN_SH);
	const status = host.mc(["status"]).stdout;

	expect(status).toContain("== client (cage on this host)");
	expect(status).not.toContain("== guard");
	expect(host.recorded()).toContain("client/linux/run.sh health --name lamo --port 8766 --token-file /t/token");
	expect(host.starting(["launchctl", "ssh"])).toEqual([]);
});

test("on a Mac the client is a LaunchAgent: status reads launchd and the guard", () => {
	const host = checkout(LOCAL);
	const status = host.mc(["status"]).stdout;

	expect(status).toContain("== client (launchd)");
	expect(status).toContain("== guard");
	expect(host.starting(["launchctl print"]).length).toBeGreaterThan(0);
});

test("on a Mac, up writes the plists before it starts the server", () => {
	const host = checkout(LOCAL);

	executable(join(host.bin, "bun"), "#!/bin/sh\nexit 1\n");

	expect(host.mc(["up"]).code).not.toBe(0);
	expect(host.recorded()).toEqual([`launchctl print gui/${UID}/dev.lamo.mc.client`]);
});

test("on a Mac, stop-client boots out only the client, and restart-client of the default set kickstarts it", () => {
	const host = checkout(LOCAL);

	host.mc(["stop-client"]);

	expect(host.recorded()).toContain(`launchctl bootout gui/${UID}/dev.lamo.mc.client`);
	expect(host.starting(["pkill", "run.sh", "ssh"])).toEqual([]);

	writeFileSync(host.calls, "");

	expect(host.mc(["restart-client"]).code).toBe(0);
	expect(host.recorded()).toEqual([`launchctl kickstart -k gui/${UID}/dev.lamo.mc.client`]);
});

test("on a Mac, start-client refuses a bridge port something listens on and loads no client", async () => {
	const host = checkout(LOCAL);
	using listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });

	writeFileSync(join(host.root, "run", "site.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_CLIENT_PORT=${listener.port}\n`);
	executable(join(host.bin, "bun"), "#!/bin/sh\nexit 0\n");
	executable(join(host.bin, "lsof"), `${RECORDING}echo 12345\n`);
	executable(join(host.bin, "launchctl"), `${RECORDING}exit 1\n`);

	const start = await Bun.spawn(["bash", join(host.root, "tools", "mc.sh"), "start-client"], {
		env: { ...cleanEnvironment(), PATH: `${host.bin}:${process.env["PATH"] ?? ""}`, CALLS: host.calls, HOME: host.directory },
		stderr: "pipe",
	});

	const [code, stderr] = [await start.exited, await new Response(start.stderr).text()];

	expect(code).not.toBe(0);
	expect(stderr).toContain("BridgePortInUse");
	expect(stderr).toContain("12345");
	expect(host.recorded().filter((call) => call.includes("bootstrap") || call.includes("kickstart"))).toEqual([]);
});

const MAC_CLIENT_SET = (serverDir: string): string =>
	`MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\nMC_CLIENT_DIR="/a path/client"\nMC_PLAYER=lamo_c\nMC_CLIENT_PORT=8771\nMC_SERVER_DIR=${serverDir}\n`;

const macClientHost = () => {
	const host = checkout("MC_SERVER_DIR=$SERVER_DIR\n");

	host.uname("Linux");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_c.env"), MAC_CLIENT_SET(host.serverDir));

	return host;
};

test("a set whose client is a Mac over ssh starts and stops it with the Mac's own mc.sh", () => {
	const host = macClientHost();

	for (const verb of ["start-client", "stop-client"]) {
		expect(host.mc(["--set", "lamo_c", verb]).code).toBe(0);
		expect(host.recorded()).toContain(`ssh mac cd /a\\ path/client && bash tools/mc.sh --set lamo_c ${verb}`);
	}

	expect(host.starting(["run.sh", "launchctl", "pkill"])).toEqual([]);
});

test("status of a set whose client is a Mac checks the bridge through the tunnel, not the Linux launcher, and says when the tunnel is down", () => {
	const host = macClientHost();

	host.mc(["--set", "lamo_c", "status"]);

	expect(host.recorded().some((call) => call.startsWith("curl ") && call.includes("127.0.0.1:8771/health"))).toBe(true);
	expect(host.recorded().filter((call) => call.includes("client/linux/run.sh"))).toEqual([]);

	executable(join(host.bin, "ssh"), `${RECORDING}echo '{"ok":true}'\n`);
	executable(join(host.bin, "curl"), `${RECORDING}exit 7\n`);

	expect(host.mc(["--set", "lamo_c", "status"]).stdout).toContain("unreachable");
});

test("on the Mac itself, stop-client of a named set is scoped to its launchd label", () => {
	const host = macClientHost();

	host.uname("Darwin");
	writeFileSync(join(host.root, "run", "sets", "lamo_c.env"), "MC_PLAYER=lamo_c\n");

	expect(host.mc(["--set", "lamo_c", "stop-client"]).code).toBe(0);
	expect(host.recorded()).toEqual([`launchctl print gui/${UID}/dev.lamo.mc.lamo_c.client`, `launchctl bootout gui/${UID}/dev.lamo.mc.lamo_c.client`]);
});

/** mc.sh's own `player_online` line, against an RCON that answers `list` with `reply`. */
const playerOnline = (reply: string): boolean => {
	const directory = mkdtempSync(join(tmpdir(), "mc-sh-"));

	const definition = readFileSync(MC_SH, "utf8")
		.split("\n")
		.find((line) => line.startsWith("player_online()"));

	scratch.push(directory);
	executable(join(directory, "rcon"), "#!/bin/sh\nprintf '%s\\n' \"$LIST_REPLY\"\n");

	return run(["bash", "-c", `${definition ?? ""}\nplayer_online`], { ...cleanEnvironment(), RCON: join(directory, "rcon"), PLAYER: "lamo", LIST_REPLY: reply }).code === 0;
};

test("the player is online only when the list names it exactly, not a test bot whose name holds it", () => {
	expect(playerOnline("There are 2 of a max of 20 players online: lamo, tb_alpha")).toBe(true);
	expect(playerOnline("There are 1 of a max of 20 players online: lamo")).toBe(true);
	expect(playerOnline("There are 1 of a max of 20 players online: tb_lamo")).toBe(false);
	expect(playerOnline("There are 2 of a max of 20 players online: lamo2, tb_lamo")).toBe(false);
	expect(playerOnline("There are 0 of a max of 20 players online: ")).toBe(false);
});

test("run-server sets the server directory up and then runs the server in the foreground, in the set's own directory", () => {
	const host = checkout(LOCAL);
	const run = host.mc(["run-server"]);

	expect(run.code).toBe(0);
	expect(host.recorded()).toEqual(["run.sh setup", `SERVER_DIR=${host.serverDir}/server`, "run.sh run", `SERVER_DIR=${host.serverDir}/server`]);
});

test("run-server and tunnel stop where the set does not have what they run", () => {
	const remote = checkout(`MC_SERVER_SSH="ssh serverhost"\nMC_SERVER_DIR=mc\n`);
	const local = checkout(LOCAL);

	expect(remote.mc(["run-server"]).code).toBe(2);
	expect(local.mc(["tunnel"]).code).toBe(2);
	expect([...remote.recorded(), ...local.recorded()]).toEqual([]);
});

test("tunnel forwards the set's bridge port to the same port on this host through the ssh command of its client host", () => {
	const host = checkout(`${LOCAL}MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh -i /k mac"\nMC_CLIENT_DIR=/mac/checkout\nMC_CLIENT_PORT=8773\n`);
	const tunnel = host.mc(["tunnel"]);

	expect(tunnel.code).toBe(0);
	expect(host.recorded()).toEqual(["ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:8773:127.0.0.1:8773 -i /k mac"]);
});

test("tunnel ends at MC_TUNNEL_TARGET, the bridge host as the ssh host sees it, when the set names one", () => {
	const host = checkout(`${LOCAL}MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh vm"\nMC_CLIENT_DIR=/vm/relay\nMC_CLIENT_PORT=8777\nMC_TUNNEL_TARGET=host.lima.internal\n`);

	expect(host.mc(["tunnel"]).code).toBe(0);
	expect(host.recorded()).toEqual(["ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:8777:host.lima.internal:8777 vm"]);
});

test("wait-server returns once the server answers RCON, whatever an earlier run left in the console log", () => {
	const host = checkout(LOCAL);

	executable(join(host.bin, "bun"), `#!/bin/sh\necho "bun $*" >> "$CALLS"\n[ "$(wc -l < "$CALLS")" -ge 3 ] && echo "There are 0 of a max of 20 players online:"\n[ "$(wc -l < "$CALLS")" -ge 3 ]\n`);

	expect(host.mc(["wait-server"]).code).toBe(0);
	expect(host.recorded().length).toBe(3);
});

test("without Bun on PATH, wait-server runs RCON with the Bun server/run.sh pins", () => {
	const host = checkout(LOCAL);
	const system = join(host.directory, "system");

	for (const tool of ["bash", "dirname", "sleep", "seq", "cat", "tr", "env", "id", "grep", "cut", "head", "tail"]) executable(join(system, tool), `#!/bin/sh\nexec ${Bun.which(tool) ?? tool} "$@"\n`);
	executable(join(host.root, "server", "run.sh"), '#!/bin/sh\necho "run.sh $*" >> "$CALLS"\ncase "$1" in bun-path) echo "$(dirname "$CALLS")/pinned-bun" ;; esac\n');
	executable(join(host.directory, "pinned-bun"), '#!/bin/sh\necho "pinned-bun $*" >> "$CALLS"\n');

	const waited = run([Bun.which("bash") ?? "bash", join(host.root, "tools", "mc.sh"), "wait-server"], {
		...cleanEnvironment(),
		PATH: `${system}:${host.bin}`,
		CALLS: host.calls,
		HOME: host.directory,
	});

	expect(waited.code).toBe(0);
	expect(host.recorded()).toEqual(["run.sh bun-path", `pinned-bun ${host.root}/tools/src/rcon.ts list`]);
});
