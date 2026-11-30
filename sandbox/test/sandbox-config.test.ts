import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containerSkip, runIn, statePodman } from "./support.ts";
import { ROOTFUL_SOCKET } from "../src/podman-host.ts";
import { cli, HOST_UID, hostBackedMounts, hostEnv, IMAGE, type Run, startRun, statePodmanOk, stopRun } from "./sandbox-support.ts";

const skip = await containerSkip("sandbox container tests", IMAGE);

/** Podman configuration that, if podman read it, would mount a host file and a host directory, set a variable, add a device, keep the host user's groups and run a hook on the host. */
const writeHostileConfig = (home: string) => {
	const config = join(home, ".config", "containers");
	const hooks = join(home, "hooks.d");
	const secrets = join(home, "secrets");
	const marker = join(home, "hook-ran");
	const conf = join(config, "containers.conf");

	for (const dir of [config, hooks, secrets]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(home, "host-secret"), "outside the workspace\n");
	writeFileSync(join(secrets, "token"), "outside the workspace\n");
	writeFileSync(
		conf,
		[
			"[containers]",
			`volumes = [${JSON.stringify(`${join(home, "host-secret")}:/host-secret:ro`)}]`,
			'env = ["INJECTED_SECRET=from-host-config"]',
			'devices = ["/dev/zero:/dev/injected"]',
			'annotations = ["run.oci.keep_original_groups=1"]',
			"[engine]",
			`hooks_dir = [${JSON.stringify(hooks)}]`,
			"",
		].join("\n"),
	);
	writeFileSync(join(config, "mounts.conf"), `${secrets}:/run/injected\n`);
	writeFileSync(
		join(hooks, "touch.json"),
		JSON.stringify({ version: "1.0.0", hook: { path: "/bin/sh", args: ["sh", "-c", `echo ran > ${marker}`] }, when: { always: true }, stages: ["prestart", "createRuntime"] }),
	);

	return { conf, marker };
};

describe.skipIf(skip !== null)("podman reads only the configuration the launcher writes", () => {
	/** Each way a caller could name podman configuration, given the hostile configuration's home. */
	const callerEnvs = {
		"XDG_CONFIG_HOME and HOME": (home: string): NodeJS.ProcessEnv => ({ ...hostEnv(), HOME: home, XDG_CONFIG_HOME: join(home, ".config") }),
		"CONTAINERS_CONF and CONTAINERS_CONF_OVERRIDE": (_home: string, conf: string): NodeJS.ProcessEnv => ({ ...hostEnv(), CONTAINERS_CONF: conf, CONTAINERS_CONF_OVERRIDE: conf }),
	};

	const homes: string[] = [];
	const runs: Record<string, { run: Run; marker: string }> = {};
	let hostListener: Bun.TCPSocketListener;

	beforeAll(async () => {
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });

		for (const [via, envOf] of Object.entries(callerEnvs)) {
			const home = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-hostile-"));
			const { conf, marker } = writeHostileConfig(home);

			homes.push(home);
			runs[via] = { run: await startRun(hostListener.port, envOf(home, conf)), marker };
		}
	}, 240_000);

	afterAll(async () => {
		hostListener.stop(true);

		for (const { run } of Object.values(runs)) await stopRun(run);

		for (const home of homes) rmSync(home, { recursive: true, force: true });
	});

	test.each(Object.keys(callerEnvs))("a hostile configuration named by the caller's %s adds no mount, variable, device, group or hook", (via) => {
		const entry = runs[via];

		if (entry === undefined) throw new Error(`no run through ${via}`);
		const { probed } = entry.run;
		const { marker } = entry;

		expect(
			hostBackedMounts(probed)
				.map((mount) => mount.mountpoint)
				.sort(),
		).toEqual(["/node_modules", "/node_modules/mcsdk", "/run/broker.sock", "/run/launcher", "/work"]);
		expect(probed.env_names).not.toContain("INJECTED_SECRET");
		expect(probed.dev_entries).not.toContain("injected");
		expect(probed.groups).toEqual([1000]);
		expect(existsSync(marker)).toBe(false);
	});
});

describe.skipIf(skip !== null)("an image's own settings", () => {
	const HEALTHCHECK_IMAGE = "localhost/sandbox-test-healthcheck:1";
	let context = "";
	let hostListener: Bun.TCPSocketListener;
	let run: Run;

	beforeAll(async () => {
		context = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-image-"));
		writeFileSync(join(context, "Containerfile"), `FROM ${IMAGE}\nHEALTHCHECK --interval=1s CMD true\n`);
		await statePodmanOk(["build", "--quiet", "--pull=never", "--network=none", "--format=docker", "--tag", HEALTHCHECK_IMAGE, context]);
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		run = await startRun(hostListener.port, hostEnv(), { image: HEALTHCHECK_IMAGE });
	}, 240_000);

	afterAll(async () => {
		hostListener?.stop(true);

		if (run !== undefined) await stopRun(run);
		await statePodman(["rmi", "--force", HEALTHCHECK_IMAGE]);
		rmSync(context, { recursive: true, force: true });
	});

	test("a HEALTHCHECK in the image sets up nothing on the host, so the container runs even without a systemd user session", () => {
		expect(run.probed.uid).toBe(1000);
	});
});

describe.skipIf(skip !== null)("the command's name", () => {
	let hostListener: Bun.TCPSocketListener;
	let run: Run;

	beforeAll(async () => {
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		run = await startRun(hostListener.port, hostEnv(), { interpreter: "systemd" });
	}, 120_000);

	afterAll(async () => {
		hostListener.stop(true);
		await stopRun(run);
	});

	test("a command named systemd does not put podman in systemd mode: the cgroup filesystem stays read-only", () => {
		expect(run.probed.mounts.find((mount) => mount.mountpoint === "/sys/fs/cgroup")?.options).toContain("ro");
	});
});

describe.skipIf(skip !== null)("the launcher's refusals, through its command line", () => {
	let scratch = "";
	let root = "";
	let workspace = "";
	let socketPath = "";

	const launchArgs = (...more: string[]) =>
		cli("launch", "--workspace-root", root, "--sdk", join(scratch, "empty"), "--libraries", join(scratch, "empty"), "--socket", socketPath, "--image", IMAGE, ...more, "--", "true");

	let socket: Bun.UnixSocketListener<undefined>;

	beforeAll(() => {
		scratch = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-refusals-")));
		root = join(scratch, "runs");
		workspace = join(root, "workspace");
		socketPath = join(scratch, "broker.sock");
		mkdirSync(workspace, { recursive: true });
		socket = Bun.listen({ unix: socketPath, socket: { data: () => undefined } });
	});

	afterAll(() => {
		socket.stop(true);
		rmSync(scratch, { recursive: true, force: true });
	});

	test("a broker socket that is not a unix socket is refused before podman runs", async () => {
		const file = join(scratch, "not-a-socket");

		writeFileSync(file, "");

		const ran = await runIn(
			cli("launch", "--workspace-root", root, "--workspace", workspace, "--sdk", join(scratch, "empty"), "--libraries", join(scratch, "empty"), "--socket", file, "--image", IMAGE, "--", "true"),
		);

		expect(ran.code).toBe(1);
		expect(ran.stderr).toContain("is not a unix socket");
	});

	test("a workspace outside the workspace root is refused, and its files keep their owner", async () => {
		const outside = join(scratch, "home");

		mkdirSync(outside);
		writeFileSync(join(outside, "precious"), "");

		const ran = await runIn(launchArgs("--workspace", outside));

		expect(ran.code).toBe(1);
		expect(ran.stderr).toContain("is not below the workspace root");
		expect(ran.stdout).toBe("");
		expect([statSync(outside).uid, statSync(join(outside, "precious")).uid]).toEqual([HOST_UID, HOST_UID]);
	});

	test("an image that is not in the store is not pulled: the launch fails without contacting its registry", async () => {
		let connections = 0;
		const registry = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: () => void (connections += 1), data: () => undefined } });

		const ran = await runIn(
			cli(
				"launch",
				"--workspace-root",
				root,
				"--workspace",
				workspace,
				"--sdk",
				join(scratch, "empty"),
				"--libraries",
				join(scratch, "empty"),
				"--socket",
				socketPath,
				"--image",
				`127.0.0.1:${registry.port}/sandbox/absent:1`,
				"--",
				"true",
			),
		);

		registry.stop(true);
		expect(ran.code).not.toBe(0);
		expect(connections).toBe(0);
	});

	test("a rootful CONTAINER_HOST is refused and nothing runs", async () => {
		const ran = await runIn(launchArgs("--workspace", workspace), { ...hostEnv(), CONTAINER_HOST: `unix://${ROOTFUL_SOCKET}` });

		expect(ran.code).toBe(1);
		expect(ran.stderr).toContain(ROOTFUL_SOCKET);
		expect(ran.stdout).toBe("");
	});
});
