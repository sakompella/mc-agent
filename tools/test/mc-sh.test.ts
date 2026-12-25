import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playerOnline } from "../src/mc/game.ts";
import { cleanEnvironment, executable, RECORDING } from "./fake-host.ts";
import { checkout, LOCAL, rconServer, removeCheckouts, spawn } from "./mc-sh-checkout.ts";

afterEach(removeCheckouts);

test("with the server on this host, status asks the checkout's run.sh about the server directory", async () => {
	const host = checkout(LOCAL);

	expect((await host.mc(["status"])).stdout).toContain("== server (server/run.sh on this Mac)\n  running pid 4242");
	expect(host.recorded()).toContain("run.sh status");
	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.starting(["ssh"])).toEqual([]);
});

test("with the server on this host, down stops the checkout's run.sh and the server log is the console log run.sh writes", async () => {
	const host = checkout(LOCAL);

	await host.mc(["down"]);

	expect(host.recorded()).toContain("run.sh stop");
	expect(host.starting(["ssh"])).toEqual([]);
	expect((await host.mc(["logs", "server"])).stdout).toContain("Done (3.1s)!");
});

test("a player of another set's server cannot start, stop or build that server", async () => {
	const host = checkout(LOCAL);

	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_e2.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_PLAYER=lamo_e2\nMC_PLAYER_OF=lamo_e\n`);

	for (const verb of ["up", "down", "sync-server", "run-server"]) {
		const result = await host.mc([verb], "lamo_e2");

		expect([verb, result.code, result.stderr]).toEqual([verb, 2, `set lamo_e2 is a player of lamo_e's server; run '${verb}' on set lamo_e\n`]);
	}

	expect(host.recorded()).toEqual([]);
	expect((await host.mc(["status"], "lamo_e2")).stdout).toContain("== server (server/run.sh on this Mac)");
});

test("MC_SERVER_SSH runs the server host's own copy of run.sh through ssh", async () => {
	const host = checkout('MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=mc-server\n');

	expect((await host.mc(["status"])).stdout).toContain("== server (server/run.sh over ssh)");
	await host.mc(["down"]);

	expect(host.recorded()).toContain("ssh host bash mc-server/server/run.sh status");
	expect(host.recorded()).toContain("ssh host bash mc-server/server/run.sh stop");
	expect(host.recorded()).not.toContain("run.sh status");
});

test("every command on the server host sources MC_SERVER_ENV first", async () => {
	const host = checkout('MC_SERVER_SSH="ssh host"\nMC_SERVER_DIR=lamo/server\nMC_SERVER_ENV=lamo/env.sh\n');

	await host.mc(["status"]);
	await host.mc(["logs", "server"]);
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
MC_SERVER_HOST=127.0.0.1
MC_SERVER_PORT=25599
MC_CLIENT_SSH="ssh clienthost"
MC_CLIENT_DIR=lamo/mc
MC_CLIENT_ENV=lamo/env.sh
MC_CLIENT_NODE=129
MC_CLIENT_PORT=8771
`;

const CLIENT_RUN_SH = "bash lamo/mc/client/linux/run.sh";

/** MC_CLIENT_SSH: the client is run.sh in the client host's checkout; RCON is a fake server that says the player is online. */
const clientHost = async () => {
	const host = checkout(CLIENT_HOST);
	const rcon = await rconServer(host.root, () => "There are 1 of a max of 20 players online: lamo");

	writeFileSync(join(host.root, "run", "site.env"), `${CLIENT_HOST}MC_RCON_PORT=${rcon.port}\n`);
	executable(join(host.bin, "ssh"), FAKE_SSH);

	return host;
};

test("with MC_CLIENT_SSH, up passes the set's MC_CLIENT_RENDERER and MC_CLIENT_FAST_TICKS to the client host's run.sh", async () => {
	const host = await clientHost();

	appendFileSync(join(host.root, "run", "site.env"), "MC_CLIENT_RENDERER=llvmpipe\nMC_CLIENT_FAST_TICKS=true\n");
	await host.mc(["up"]);

	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} start --name lamo --port 8771 --node 129 --renderer llvmpipe --fast-ticks true --server 127.0.0.1:25599`);
});

test("with MC_CLIENT_SSH, up starts the client on its host with its set and server address, and launchd stays out of it", async () => {
	const host = await clientHost();
	const up = await host.mc(["up"]);

	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} start --name lamo --port 8771 --node 129 --server 127.0.0.1:25599`);
	expect(host.starting(["launchctl", "pkill"])).toEqual([]);
	expect(up.stdout).toContain("up. bridge: 127.0.0.1:8771 on the client host (token: run/bridge-token there)");
	expect(up.stdout).not.toContain("8766");
});

test("a setting in the environment overrides the set's file for the whole command", async () => {
	const host = await clientHost();

	await spawn(["bash", join(host.root, "tools", "mc.sh"), "up"], { ...host.env(), MC_SERVER_PORT: "25600" });

	expect(host.starting([`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} start`])).toEqual([expect.stringContaining("--server 127.0.0.1:25600")]);
});

test("with MC_CLIENT_SSH, up leaves a running client alone", async () => {
	const host = await clientHost();

	await host.mc(["up"]);

	expect((await host.mc(["up"])).stdout).toContain("client already running");
	expect(host.starting(["ssh clienthost"]).filter((call) => call.includes(" start ")).length).toBe(1);
});

test("with MC_CLIENT_SSH, down stops the client over ssh, never touches launchd or the guard, and succeeds when both stop", async () => {
	const host = await clientHost();

	expect((await host.mc(["down"])).code).toBe(0);
	expect(host.recorded()).toContain(`ssh clienthost . lamo/env.sh && ${CLIENT_RUN_SH} stop --name lamo --port 8771`);
	expect(host.recorded().filter((call) => call.startsWith("pkill") || call.includes("mc.client"))).toEqual([]);
});

test("down stops the server even when the client host is unreachable, and fails with ssh's code", async () => {
	const host = await clientHost();

	executable(join(host.bin, "ssh"), `${RECORDING}case "$1" in clienthost) exit 255 ;; esac\n`);
	const down = await host.mc(["down"]);

	expect(host.recorded()).toContain("ssh serverhost bash lamo/server/server/run.sh stop");
	expect(down.stdout).toContain("down");
	expect(down.code).toBe(255);
});

test("with MC_CLIENT_SSH, status asks the client host and has no guard section, and the client log is read there", async () => {
	const host = await clientHost();
	const status = (await host.mc(["status"])).stdout;

	await host.mc(["logs", "client"]);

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

const SET_B = `MC_SERVER_HOST=127.0.0.1
MC_SERVER_PORT=25566
MC_RCON_PORT=$RCON_PORT
MC_SERVER_DIR=$SERVER_DIR
MC_PLAYER=lamo_b
MC_CLIENT_PORT=8767
MC_CLIENT_TOKEN_FILE="/t/lamo b.token"
MC_CLIENT_NODE=129
`;

const SET_B_TOKEN = "--token-file /t/lamo b.token";

/** --set NAME reads run/sets/NAME.env instead of run/site.env; here the server and the client are on this Linux host, and only the named set's settings reach the fake RCON server. */
const namedSet = async () => {
	const host = checkout("MC_SERVER_HOST=127.0.0.1\nMC_SERVER_DIR=/the/default/set\n");
	const rcon = await rconServer(host.root, () => "There are 1 of a max of 20 players online: lamo_b");

	host.uname("Linux");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_b.env"), SET_B.replace("$SERVER_DIR", host.serverDir).replace("$RCON_PORT", String(rcon.port)));
	executable(join(host.root, "client", "linux", "run.sh"), FAKE_CLIENT_RUN_SH);

	return { ...host, rcon };
};

test("up of a named set starts its client with its player, port, token, node and server, and builds its own server directory", async () => {
	const host = await namedSet();
	const up = await host.mc(["--set", "lamo_b", "up"]);

	expect(up.code).toBe(0);
	expect(host.recorded()).toContain(`client/linux/run.sh start --name lamo_b --port 8767 ${SET_B_TOKEN} --node 129 --server 127.0.0.1:25566`);
	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.recorded()).not.toContain("SERVER_DIR=/the/default/set/server");
	expect(host.starting(["launchctl", "pkill", "ssh"])).toEqual([]);
});

test("RCON reads the same named set and places its player", async () => {
	const host = await namedSet();

	await host.mc(["--set", "lamo_b", "up"]);

	expect(host.rcon.commands).toContain("time set noon");
	expect(host.rcon.commands).toContain("tp lamo_b 900.5 77 101.5 0 5");
});

test("status of a named set asks its client and has no guard section", async () => {
	const host = await namedSet();
	const status = (await host.mc(["--set", "lamo_b", "status"])).stdout;

	expect(status).toContain("== client (cage on this host)");
	expect(status).not.toContain("== guard");
	expect(host.recorded()).toContain(`client/linux/run.sh health --name lamo_b --port 8767 ${SET_B_TOKEN}`);
});

test("status prints a stale client's 503 answer as an answer, not as unreachable", async () => {
	const host = await namedSet();

	executable(join(host.root, "client", "linux", "run.sh"), `#!/bin/sh\necho '{"ok":false,"tick_age_ms":4200}'\nexit 22\n`);
	const status = (await host.mc(["--set", "lamo_b", "status"])).stdout;

	expect(status).toContain('{"ok":false,"tick_age_ms":4200}');
	expect(status).not.toContain("unreachable");
});

test("a set without its file, or with a path for a name, stops before anything runs", async () => {
	const host = await namedSet();
	const missing = await host.mc(["--set", "lamo_c", "status"]);

	expect([missing.code, (await host.mc(["--set", "../site", "status"])).code]).toEqual([2, 2]);
	expect(missing.stderr).toContain("run/sets/lamo_c.env");
	expect(host.recorded()).toEqual([]);
});

test("LAMO_SET picks the set as --set does, and --set wins over it", async () => {
	const host = await namedSet();
	const status = (await host.mc(["status"], "lamo_b")).stdout;

	expect(host.recorded()).toContain(`SERVER_DIR=${host.serverDir}/server`);
	expect(host.recorded()).toContain(`client/linux/run.sh health --name lamo_b --port 8767 ${SET_B_TOKEN}`);
	expect(status).toContain("127.0.0.1:25566");
	expect(host.recorded()).not.toContain("SERVER_DIR=/the/default/set/server");

	await host.mc(["--set", "lamo", "status"], "lamo_b");

	expect(host.recorded()).toContain("SERVER_DIR=/the/default/set/server");
	expect(host.recorded()).toContain("client/linux/run.sh health --name lamo --port 8766");
});

test("restart-client stops and starts a named set's client on this host", async () => {
	const host = await namedSet();

	writeFileSync(join(host.directory, "started"), "");
	const restart = await host.mc(["restart-client"], "lamo_b");

	expect(restart.code).toBe(0);
	expect(host.recorded()).toContain(`client/linux/run.sh stop --name lamo_b --port 8767 ${SET_B_TOKEN}`);
	expect(host.recorded()).toContain(`client/linux/run.sh start --name lamo_b --port 8767 ${SET_B_TOKEN} --node 129 --server 127.0.0.1:25566`);
	expect(host.starting(["launchctl", "pkill", "ssh"])).toEqual([]);
});

test("where install-units enabled the set's client unit, the client starts only through systemctl, and a stop also ends a client run.sh started outside the unit", async () => {
	const host = await namedSet();
	const stop = `client/linux/run.sh stop --name lamo_b --port 8767 ${SET_B_TOKEN}`;

	host.enableUnit("lamo-client@lamo_b.service");

	for (const verb of ["start-client", "restart-client", "stop-client"]) expect((await host.mc([verb], "lamo_b")).code).toBe(0);

	expect(host.recorded().filter((call) => call.startsWith("systemctl --user start ") || call.startsWith("systemctl --user stop ") || /run\.sh (start|stop)/.test(call))).toEqual([
		"systemctl --user start lamo-client@lamo_b.service",
		"systemctl --user stop lamo-client@lamo_b.service",
		stop,
		"systemctl --user start lamo-client@lamo_b.service",
		"systemctl --user stop lamo-client@lamo_b.service",
		stop,
	]);
	expect((await host.mc(["status"], "lamo_b")).stdout).toContain("== client (lamo-client@lamo_b.service on this host)");
});

test("on a Linux host without MC_CLIENT_SSH the client is the checkout's client/linux/run.sh, with the token file of the settings", async () => {
	const host = checkout(`${LOCAL}MC_CLIENT_TOKEN_FILE=/t/token\n`);

	host.uname("Linux");
	executable(join(host.root, "client", "linux", "run.sh"), FAKE_CLIENT_RUN_SH);
	const status = (await host.mc(["status"])).stdout;

	expect(status).toContain("== client (cage on this host)");
	expect(status).not.toContain("== guard");
	expect(host.recorded()).toContain("client/linux/run.sh health --name lamo --port 8766 --token-file /t/token");
	expect(host.starting(["launchctl", "ssh"])).toEqual([]);
});

test("a set without MC_CLIENT_PORT is a server only: up, status and down leave the client out, and the client commands refuse it", async () => {
	const host = checkout(LOCAL);

	host.uname("Linux");
	host.enableUnit("lamo-client@lamo_f.service");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_f.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_PLAYER=lamo_f\n`);
	executable(join(host.root, "client", "linux", "run.sh"), FAKE_CLIENT_RUN_SH);

	const up = await host.mc(["--set", "lamo_f", "up"]);
	const status = await host.mc(["--set", "lamo_f", "status"]);

	expect([up.code, up.stdout]).toEqual([0, expect.stringContaining("up. set lamo_f has no client")]);
	expect(status.stdout).toContain("== client\n  none: the set is a server only\n");
	expect(status.stdout).not.toContain("bridge");
	expect((await host.mc(["--set", "lamo_f", "down"])).code).toBe(0);

	for (const verb of ["start-client", "stop-client", "restart-client"]) {
		const refused = await host.mc(["--set", "lamo_f", verb]);

		expect([verb, refused.code, refused.stderr]).toEqual([verb, 2, "set lamo_f has no client (no MC_CLIENT_PORT): it is a server only\n"]);
	}

	expect(host.recorded().filter((call) => call.startsWith("client/linux/run.sh") || call.startsWith("systemctl"))).toEqual([]);
	expect(host.recorded()).toContain("run.sh stop");
});

test("the player is online only when the list names it exactly, not a test bot whose name holds it", () => {
	const online = (reply: string): boolean => playerOnline(reply, "lamo");

	expect(online("There are 2 of a max of 20 players online: lamo, tb_alpha")).toBe(true);
	expect(online("There are 1 of a max of 20 players online: lamo")).toBe(true);
	expect(online("There are 1 of a max of 20 players online: tb_lamo")).toBe(false);
	expect(online("There are 2 of a max of 20 players online: lamo2, tb_lamo")).toBe(false);
	expect(online("There are 0 of a max of 20 players online: ")).toBe(false);
});

test("run-server sets the server directory up and then runs the server in the foreground, in the set's own directory", async () => {
	const host = checkout(LOCAL);
	const run = await host.mc(["run-server"]);

	expect(run.code).toBe(0);
	expect(host.recorded()).toEqual(["run.sh setup", `SERVER_DIR=${host.serverDir}/server`, "run.sh run", `SERVER_DIR=${host.serverDir}/server`]);
});

test("run-server and tunnel stop where the set does not have what they run", async () => {
	const remote = checkout(`MC_SERVER_SSH="ssh serverhost"\nMC_SERVER_DIR=mc\n`);
	const local = checkout(LOCAL);

	expect((await remote.mc(["run-server"])).code).toBe(2);
	expect((await local.mc(["tunnel"])).code).toBe(2);
	expect([...remote.recorded(), ...local.recorded()]).toEqual([]);
});

test("tunnel forwards the set's bridge port to the same port on this host through the ssh command of its client host", async () => {
	const host = checkout(`${LOCAL}MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh -i /k mac"\nMC_CLIENT_DIR=/mac/checkout\nMC_CLIENT_PORT=8773\n`);
	const tunnel = await host.mc(["tunnel"]);

	expect(tunnel.code).toBe(0);
	expect(host.recorded()).toEqual(["ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:8773:127.0.0.1:8773 -i /k mac"]);
});

test("tunnel ends at MC_TUNNEL_TARGET, the bridge host as the ssh host sees it, when the set names one", async () => {
	const host = checkout(`${LOCAL}MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh vm"\nMC_CLIENT_DIR=/vm/relay\nMC_CLIENT_PORT=8777\nMC_TUNNEL_TARGET=host.lima.internal\n`);

	expect((await host.mc(["tunnel"])).code).toBe(0);
	expect(host.recorded()).toEqual(["ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L 127.0.0.1:8777:host.lima.internal:8777 vm"]);
});

test("wait-server returns once the server answers RCON, whatever an earlier run left in the console log", async () => {
	const host = checkout(LOCAL);
	const rcon = await rconServer(host.root, () => "There are 0 of a max of 20 players online:");
	const password = join(host.root, "server", ".rcon-password");

	writeFileSync(join(host.root, "run", "site.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_RCON_PORT=${rcon.port}\n`);
	rmSync(password);
	setTimeout(() => writeFileSync(password, "test-rcon\n"), 1500);

	const started = Date.now();

	expect((await host.mc(["wait-server"])).code).toBe(0);
	expect(Date.now() - started).toBeGreaterThan(1000);
	expect(rcon.commands).toEqual(["list"]);
});

/** A PATH of the system tools tools/mc.sh needs and the test's fakes, without Bun. */
const withoutBun = (host: ReturnType<typeof checkout>) => {
	const system = join(host.directory, "system");

	for (const tool of ["bash", "dirname", "basename", "env"]) executable(join(system, tool), `#!/bin/sh\nexec ${Bun.which(tool) ?? tool} "$@"\n`);

	return { ...cleanEnvironment(), PATH: `${system}:${host.bin}`, CALLS: host.calls, HOME: host.directory };
};

test("without Bun on PATH, tools/mc.sh runs with the Bun server/run.sh pins", async () => {
	const host = checkout(LOCAL);

	executable(join(host.root, "server", "run.sh"), '#!/bin/sh\necho "run.sh $*" >> "$CALLS"\ncase "$1" in bun-path) echo "$(dirname "$CALLS")/pinned-bun" ;; esac\n');
	executable(join(host.directory, "pinned-bun"), '#!/bin/sh\necho "pinned-bun $*" >> "$CALLS"\n');

	const waited = await spawn([Bun.which("bash") ?? "bash", join(host.root, "tools", "mc.sh"), "wait-server"], withoutBun(host));

	expect(waited.code).toBe(0);
	expect(host.recorded()).toEqual(["run.sh bun-path", `pinned-bun ${host.root}/tools/src/mc.ts wait-server`]);
});

test("without Bun on PATH, tools/mc.sh runs with the checkout's own bin/bun before it asks server/run.sh", async () => {
	const host = checkout(LOCAL);

	executable(join(host.root, "bin", "bun"), RECORDING);

	const status = await spawn([Bun.which("bash") ?? "bash", join(host.root, "tools", "mc.sh"), "status"], withoutBun(host));

	expect(status.code).toBe(0);
	expect(host.recorded()).toEqual([`bun ${host.root}/tools/src/mc.ts status`]);
});
