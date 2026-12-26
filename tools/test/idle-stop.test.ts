import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playersOnline } from "../src/mc/game.ts";
import { ARENA_LOCK, IDLE_FILES } from "../src/server-use.ts";
import { executable } from "./fake-host.ts";
import { serversHere } from "../src/mc/idle.ts";
import { bridgeServer, checkout, rconServer, removeCheckouts } from "./mc-sh-checkout.ts";

afterEach(removeCheckouts);

/** A run.sh that keeps in the file `$CALLS`.NAME whether what it runs is up. */
const stateful = (name: string): string => `#!/bin/sh
up="$CALLS.${name}"
echo "${name} $1" >> "$CALLS"
case "$1" in
  status) [ -f "$up" ] ;;
  start) touch "$up" ;;
  stop) rm -f "$up" ;;
esac
`;

const IDLE_BRIDGE = JSON.stringify({ nowMs: 5000, lease: { id: "a", expiresAtMs: 4000 } });

interface Stack {
	/** The server's answer to `list`, after "players online:"; the set's own hidden client by default. */
	readonly online?: string;
	readonly bridge?: string;
	readonly settings?: string;
	readonly saveAnswer?: string;
	/** `online` once the worlds were saved. */
	readonly onlineAfterSave?: string;
}

/** Set lamo_t with its server and its client up on this Linux host, last used two hours ago and checked a minute ago. */
const idleStack = async ({ online = "lamo_t", bridge = IDLE_BRIDGE, settings = "", saveAnswer = "Saved the game", onlineAfterSave = online }: Stack = {}) => {
	let saved = false;
	const host = checkout('MC_SERVER_SSH="ssh elsewhere"\nMC_SERVER_DIR=/elsewhere\n');

	const rcon = await rconServer(host.root, (command) => {
		if (command !== "list") {
			saved = true;

			return saveAnswer;
		}

		return `There are 1 of a max of 4 players online: ${saved ? onlineAfterSave : online}`;
	});

	const { port } = bridgeServer(bridge);
	const dir = join(host.serverDir, "run", "idle");
	const arenaLock = join(host.root, "run", "servers", "127.0.0.1-25599", ARENA_LOCK);
	const file = (name: keyof typeof IDLE_FILES): string => join(dir, IDLE_FILES[name]);

	const old = (path: string, minutes: number): void => {
		const at = Date.now() / 1000 - minutes * 60;

		writeFileSync(path, "");
		utimesSync(path, at, at);
	};

	const aged = (name: "lastUsed" | "lastCheck", minutes: number): void => old(file(name), minutes);
	const startedAgo = (minutes: number): void => old(join(host.serverDir, "server", "run.pid"), minutes);

	host.uname("Linux");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_t.token"), "token");
	writeFileSync(
		join(host.root, "run", "sets", "lamo_t.env"),
		`MC_SERVER_HOST=127.0.0.1\nMC_SERVER_PORT=25599\nMC_RCON_PORT=${rcon.port}\nMC_SERVER_DIR=${host.serverDir}\nMC_PLAYER=lamo_t\nMC_CLIENT_PORT=${port}\nMC_CLIENT_TOKEN_FILE=${host.root}/run/sets/lamo_t.token\n${settings}`,
	);
	executable(join(host.root, "server", "run.sh"), stateful("server"));
	executable(join(host.root, "client", "linux", "run.sh"), stateful("client"));

	for (const part of ["server", "client"]) writeFileSync(`${host.calls}.${part}`, "");

	mkdirSync(dir, { recursive: true });
	aged("lastUsed", 120);
	aged("lastCheck", 1);
	startedAgo(180);

	const up = (): ReadonlyArray<string> => ["server", "client"].filter((part) => existsSync(`${host.calls}.${part}`));

	const logged = () =>
		readFileSync(file("log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

	return { ...host, rcon, arenaLock, file, aged, startedAgo, up, logged };
};

/** Holds the flock on `path` until the returned function runs. */
const hold = async (path: string) => {
	mkdirSync(join(path, ".."), { recursive: true });

	const holder = Bun.spawn(["flock", path, "sh", "-c", "echo held; exec cat"], { stdin: "pipe", stdout: "pipe" });

	await holder.stdout.getReader().read();

	return async (): Promise<void> => {
		await holder.stdin.end();
		await holder.exited;
	};
};

test("a stack unused past its limit is saved and then stopped, its client before its server, and the log says why", async () => {
	const stack = await idleStack();
	const checked = await stack.mc(["idle-stop"]);

	expect([checked.code, checked.stderr]).toEqual([0, ""]);
	expect(checked.stdout).toContain("lamo_t: stopped in ");
	expect(stack.rcon.commands).toEqual(["list", "save-all flush", "list"]);
	expect(stack.up()).toEqual([]);
	expect(stack.starting(["client stop", "server stop"])).toEqual(["client stop", "server stop"]);
	expect(stack.logged()).toEqual([expect.objectContaining({ set: "lamo_t", event: "stopped", clients: ["lamo_t"], failed: [], reason: expect.stringContaining("unused for 120.0 min (limit 60)") })]);
});

test("with boot units, every unit of the set stops, the recording proxy after the server, and a wake starts them in the order they need", async () => {
	const stack = await idleStack();
	const units = ["server", "client", "replay"].map((kind) => `lamo-${kind}@lamo_t.service`);

	stack.enableUnit(...units);
	await stack.mc(["idle-stop"]);

	const systemctl = () => stack.starting(["systemctl --user start", "systemctl --user stop"]).map((call) => call.replace("systemctl --user ", "").replace("@lamo_t.service", ""));

	expect(systemctl()).toEqual(["stop lamo-client", "stop lamo-server", "stop lamo-replay"]);

	expect((await stack.mc(["--set", "lamo_t", "wake"])).code).toBe(0);
	expect(systemctl().slice(3)).toEqual(["start lamo-server", "start lamo-replay", "start lamo-client"]);
});

test("whoever uses the server, or may, keeps it up and starts the count again", async () => {
	const controlled = JSON.stringify({ nowMs: 5000, lease: { id: "a", expiresAtMs: 5500 } });

	const cases: ReadonlyArray<readonly [Stack, string]> = [
		[{ online: "lamo_t, Aditya" }, "in use: Aditya is on the server"],
		[{ online: "lamo_t, tb_alpha" }, "in use: tb_alpha is on the server"],
		[{ bridge: controlled }, "in use: an agent controls lamo_t"],
		[{ bridge: controlled, online: "" }, "in use: an agent controls lamo_t"],
		[{ bridge: "busy" }, "in use: cannot tell: lamo_t is on the server"],
		[{ onlineAfterSave: "lamo_t, Aditya" }, "in use: Aditya is on the server"],
	];

	for (const [state, said] of cases) {
		const stack = await idleStack(state);

		expect((await stack.mc(["idle-stop"])).stdout).toContain(said);
		expect(stack.up()).toEqual(["server", "client"]);
		expect(readFileSync(stack.file("lastUsed"), "utf8")).not.toBe("");
	}
});

test("a server that does not answer is left running", async () => {
	const stack = await idleStack();

	writeFileSync(join(stack.root, "server", ".rcon-password"), "wrong\n");

	expect((await stack.mc(["idle-stop"])).stdout).toContain("in use: cannot tell: the server does not list its players");
	expect(stack.up()).toEqual(["server", "client"]);
});

test("a held arena lock, live lock or run lock, which a run from any checkout holds, keeps the stack up without a word to its server, so a run and what queues behind it are never touched", async () => {
	const stack = await idleStack();

	for (const lock of [stack.arenaLock, join(stack.directory, "lamo", "tmp", "live-lamo_t.lock"), stack.file("runLock")]) {
		const release = await hold(lock);

		expect((await stack.mc(["idle-stop"])).stdout).toContain(`in use: ${lock} is held`);
		await release();
		stack.aged("lastUsed", 120);
	}

	expect(stack.rcon.commands).toEqual([]);
	expect(stack.up()).toEqual(["server", "client"]);
});

test("a player set's live lock keeps the server it plays on up", async () => {
	const stack = await idleStack();

	writeFileSync(join(stack.root, "run", "sets", "lamo_u.env"), "MC_PLAYER_OF=lamo_t\nMC_PLAYER=Juniper\n");
	const release = await hold(join(stack.directory, "lamo", "tmp", "live-lamo_u.lock"));

	expect((await stack.mc(["idle-stop"])).stdout).toContain("live-lamo_u.lock is held");
	await release();
});

test("the count starts when the checks do: after the first check, and after a time with none", async () => {
	const stack = await idleStack();

	for (const minutes of [16, 600]) {
		stack.aged("lastUsed", 120);
		stack.aged("lastCheck", minutes);

		expect((await stack.mc(["idle-stop"])).stdout).toContain("not watched until now, so counting from here");
		expect((await stack.mc(["idle-stop"])).stdout).toContain("unused for 0.0 of 60 min");
	}

	expect(stack.up()).toEqual(["server", "client"]);
});

test("a server somebody has just started by hand gets the whole limit", async () => {
	const stack = await idleStack();

	stack.startedAgo(10);

	expect((await stack.mc(["idle-stop"])).stdout).toContain("unused for 10.0 of 60 min");
});

test("MC_IDLE_STOP_MINUTES sets the limit, 0 is never, and anything else is refused", async () => {
	const said = async (value: string) => (await idleStack({ settings: `MC_IDLE_STOP_MINUTES=${value}\n` })).mc(["idle-stop"]);

	expect((await said("180")).stdout).toContain("unused for 120.0 of 180 min");
	expect((await said("0")).stdout).toContain("never stopped");
	expect(await said("soon")).toMatchObject({ code: 1, stderr: expect.stringContaining("MC_IDLE_STOP_MINUTES must be a number of minutes") });
});

test("a stack whose worlds were not saved is left running, and the log says so", async () => {
	const stack = await idleStack({ saveAnswer: "Unable to save the game (is there enough disk space?)" });

	await stack.mc(["idle-stop"]);

	expect(stack.up()).toEqual(["server", "client"]);
	expect(stack.logged()).toEqual([expect.objectContaining({ event: "left-running", reason: expect.stringContaining("enough disk space") })]);
});

test("wake starts the server and the client an idle stop stopped, once, and leaves alone a stack that was taken down on purpose", async () => {
	const stack = await idleStack();

	await stack.mc(["idle-stop"]);
	expect((await stack.mc(["--set", "lamo_t", "wake"])).code).toBe(0);
	expect(stack.up()).toEqual(["server", "client"]);
	expect(stack.logged().map((line) => line.event)).toEqual(["stopped", "started"]);
	expect((await stack.mc(["idle-stop"])).stdout).toContain("unused for 0.0 of 60 min");

	stack.aged("lastUsed", 120);
	await stack.mc(["idle-stop"]);
	await stack.mc(["--set", "lamo_t", "down"]);
	await stack.mc(["--set", "lamo_t", "wake"]);

	expect(stack.up()).toEqual([]);
});

test("a client that does not start again does not keep the server from its next run", async () => {
	const stack = await idleStack();

	await stack.mc(["idle-stop"]);
	executable(join(stack.root, "client", "linux", "run.sh"), `#!/bin/sh\nexit 3\n`);

	expect((await stack.mc(["--set", "lamo_t", "wake"])).code).toBe(0);
	expect(stack.up()).toEqual(["server"]);
	expect(stack.logged().at(-1)).toMatchObject({ event: "started", failed: ["starting the client of lamo_t"] });
	expect(existsSync(stack.file("stopped"))).toBe(false);
});

test("a check of every server reads each set's own file, whatever server this process's environment names", async () => {
	const { root } = await idleStack();
	const own = serversHere(root, {}).map(({ owner, dir }) => [owner.name, dir]);

	expect(own.map(([name]) => name)).toEqual(["lamo_t"]);
	expect(serversHere(root, { MC_SERVER_DIR: root, MC_SERVER_SSH: "ssh elsewhere" }).map(({ owner, dir }) => [owner.name, dir])).toEqual(own);
});

test("a server on another host is neither checked nor started", async () => {
	const stack = await idleStack({ settings: 'MC_SERVER_SSH="ssh elsewhere"\n' });

	expect(await stack.mc(["--set", "lamo_t", "idle-stop"])).toMatchObject({ code: 2, stderr: "set lamo_t's server is not on this host\n" });
	expect((await stack.mc(["idle-stop"])).stdout).toBe("");
});

test("the players of a list answer, none when nobody is on, and undefined for another answer", () => {
	expect(playersOnline("There are 2 of a max of 4 players online: lamo, tb_alpha\n")).toEqual(["lamo", "tb_alpha"]);
	expect(playersOnline("There are 0 of a max of 4 players online: ")).toEqual([]);
	expect(playersOnline("Unknown command")).toBeUndefined();
});
