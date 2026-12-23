import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executable, RECORDING } from "./fake-host.ts";
import { bridgeServer, checkout, LOCAL, removeCheckouts, UID } from "./mc-sh-checkout.ts";

afterEach(removeCheckouts);

test("on a Mac the client is a LaunchAgent: status reads launchd and the guard", async () => {
	const host = checkout(LOCAL);
	const status = (await host.mc(["status"])).stdout;

	expect(status).toContain("== client (launchd)");
	expect(status).toContain("== guard");
	expect(host.starting(["launchctl print"]).length).toBeGreaterThan(0);
});

test("on a Mac, up writes the plists before it starts the server", async () => {
	const host = checkout(LOCAL);

	writeFileSync(join(host.root, "run", "launchd"), "a file where the plists go, so they cannot be written");

	const up = await host.mc(["up"]);

	expect(up.code).not.toBe(0);
	expect(host.recorded()).toEqual([`launchctl print gui/${UID}/dev.lamo.mc.client`]);
});

test("on a Mac, start-client writes the client's plist and loads it", async () => {
	const host = checkout(LOCAL);
	const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });

	free.stop(true);
	writeFileSync(join(host.root, "run", "site.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_CLIENT_PORT=${free.port}\n`);
	executable(join(host.bin, "launchctl"), `${RECORDING}exit 1\n`);
	await host.mc(["start-client"]);

	expect(await Bun.file(join(host.root, "run", "launchd", "dev.lamo.mc.client.plist")).text()).toContain("<string>dev.lamo.mc.client</string>");
	expect(host.starting(["launchctl bootstrap"])).toEqual([`launchctl bootstrap gui/${UID} ${host.directory}/Library/LaunchAgents/dev.lamo.mc.client.plist`]);
});

test("on a Mac, stop-client boots out only the client, and restart-client of the default set kickstarts it", async () => {
	const host = checkout(LOCAL);

	await host.mc(["stop-client"]);

	expect(host.recorded()).toContain(`launchctl bootout gui/${UID}/dev.lamo.mc.client`);
	expect(host.starting(["pkill", "run.sh", "ssh"])).toEqual([]);

	writeFileSync(host.calls, "");

	expect((await host.mc(["restart-client"])).code).toBe(0);
	expect(host.recorded()).toEqual([`launchctl kickstart -k gui/${UID}/dev.lamo.mc.client`]);
});

test("on a Mac, start-client refuses a bridge port something listens on and loads no client", async () => {
	const host = checkout(LOCAL);
	using listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });

	writeFileSync(join(host.root, "run", "site.env"), `${LOCAL.replace("$SERVER_DIR", host.serverDir)}MC_CLIENT_PORT=${listener.port}\n`);
	executable(join(host.bin, "lsof"), `${RECORDING}echo 12345\n`);
	executable(join(host.bin, "launchctl"), `${RECORDING}exit 1\n`);

	const start = await host.mc(["start-client"]);

	expect(start.code).not.toBe(0);
	expect(start.stderr).toContain("BridgePortInUse");
	expect(start.stderr).toContain("12345");
	expect(host.recorded().filter((call) => call.includes("bootstrap") || call.includes("kickstart"))).toEqual([]);
});

test("run.sh gets the set's MC_SERVER_RUNTIME and MC_SERVER_HOST for a server in an Apple Container, and neither for a native one", async () => {
	for (const [settings, expected] of [
		[`${LOCAL}MC_SERVER_RUNTIME=apple-container\n`, "apple-container 127.0.0.1"],
		[LOCAL, "unset unset"],
	] as const) {
		const host = checkout(settings);

		executable(join(host.root, "server", "run.sh"), `${RECORDING}echo "runtime \${MC_SERVER_RUNTIME-unset} \${MC_SERVER_HOST-unset}" >> "$CALLS"\n`);

		expect((await host.mc(["run-server"])).code).toBe(0);
		expect(host.recorded().filter((call) => call.startsWith("runtime"))).toEqual([`runtime ${expected}`, `runtime ${expected}`]);
	}
});

const MAC_CLIENT_SET = (serverDir: string, port = 8771): string =>
	`MC_CLIENT_PLATFORM=Darwin\nMC_CLIENT_SSH="ssh mac"\nMC_CLIENT_DIR="/a path/client"\nMC_PLAYER=lamo_c\nMC_CLIENT_PORT=${port}\nMC_SERVER_DIR=${serverDir}\n`;

const macClientHost = () => {
	const host = checkout("MC_SERVER_DIR=$SERVER_DIR\n");

	host.uname("Linux");
	mkdirSync(join(host.root, "run", "sets"));
	writeFileSync(join(host.root, "run", "sets", "lamo_c.env"), MAC_CLIENT_SET(host.serverDir));

	return host;
};

test("a set whose client is a Mac over ssh starts and stops it with the Mac's own mc.sh", async () => {
	const host = macClientHost();

	for (const verb of ["start-client", "stop-client"]) {
		expect((await host.mc(["--set", "lamo_c", verb])).code).toBe(0);
		expect(host.recorded()).toContain(`ssh mac cd '/a path/client' && bash tools/mc.sh --set lamo_c ${verb}`);
	}

	expect(host.starting(["run.sh", "launchctl", "pkill"])).toEqual([]);
});

test("status of a set whose client is a Mac checks the bridge through the tunnel, not the Linux launcher, and says when the tunnel is down", async () => {
	const host = macClientHost();
	const bridge = bridgeServer('{"ok":true}');

	writeFileSync(join(host.root, "run", "sets", "lamo_c.env"), MAC_CLIENT_SET(host.serverDir, bridge.port));
	writeFileSync(join(host.root, "run", "bridge-token"), "the-token\n");

	expect((await host.mc(["--set", "lamo_c", "status"])).stdout).toContain('== bridge /health\n{"ok":true}\n');
	expect(bridge.requests).toEqual([{ path: "/health", authorization: "Bearer the-token" }]);
	expect(host.recorded().filter((call) => call.includes("client/linux/run.sh"))).toEqual([]);

	executable(join(host.bin, "ssh"), `${RECORDING}echo '{"ok":true}'\n`);
	await bridge.stop();

	expect((await host.mc(["--set", "lamo_c", "status"])).stdout).toContain("unreachable");
});

test("on the Mac itself, stop-client of a named set is scoped to its launchd label", async () => {
	const host = macClientHost();

	host.uname("Darwin");
	writeFileSync(join(host.root, "run", "sets", "lamo_c.env"), "MC_PLAYER=lamo_c\nMC_CLIENT_PORT=8768\n");

	expect((await host.mc(["--set", "lamo_c", "stop-client"])).code).toBe(0);
	expect(host.recorded()).toEqual([`launchctl print gui/${UID}/dev.lamo.mc.lamo_c.client`, `launchctl bootout gui/${UID}/dev.lamo.mc.lamo_c.client`]);
});
