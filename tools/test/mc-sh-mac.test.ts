import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanEnvironment, executable, RECORDING } from "./fake-host.ts";
import { checkout, LOCAL, removeCheckouts, UID } from "./mc-sh-checkout.ts";

afterEach(removeCheckouts);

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
