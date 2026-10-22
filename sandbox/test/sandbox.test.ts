import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { checkPodman, ROOTFUL_SOCKET } from "../src/launcher.ts";

const IMAGE = process.env.LAMO_SANDBOX_TEST_IMAGE ?? "docker.io/library/python:3.13-alpine";

const SANDBOX_DIR = join(import.meta.dir, "..");

type Mount = { root: string; mountpoint: string; fstype: string };

type Probed = {
	uid: number;
	gid: number;
	groups: number[];
	cap_eff: string;
	no_new_privs: string;
	seccomp: string;
	ping: unknown;
	unknown_kind: { ok: boolean; error: { code: string } };
	log: unknown;
	interfaces: string[];
	connect_host_loopback: number | null;
	connect_outside: number | null;
	unshare_user: number | null;
	unshare_mount: number | null;
	unshare_net: number | null;
	clone_newuser: number | null;
	clone3: number | null;
	mount_tmpfs: number | null;
	thread_runs: boolean;
	subprocess_runs: boolean;
	workspace_write: number | null;
	workspace_entries: string[];
	root_write: number | null;
	mounts: Mount[];
};

const ENOSYS = 38;

const EROFS = 30;

const ECONNREFUSED = 111;

const ENETUNREACH = 101;

const podmanEnv = (): NodeJS.ProcessEnv => process.env;

/** Why these tests cannot run here, or null. A podman the launcher would refuse is not a place to run a sandbox. */
const skipReason = async (): Promise<string | null> => {
	const podman = await checkPodman(podmanEnv());

	if (podman.isErr()) return podman.error.message;
	const image = Bun.spawn([podman.value, "image", "exists", IMAGE], { env: podmanEnv(), stdout: "ignore", stderr: "ignore" });

	return (await image.exited) === 0 ? null : `image ${IMAGE} is not in podman's storage; run: podman pull ${IMAGE}`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED sandbox container tests: ${skip}`);

const runIn = async (command: string[], env: NodeJS.ProcessEnv = podmanEnv()): Promise<{ code: number; stdout: string; stderr: string }> => {
	const proc = Bun.spawn(command, { cwd: SANDBOX_DIR, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { code, stdout, stderr };
};

const cli = (...args: string[]): string[] => [process.execPath, "src/cli.ts", ...args];

/** The workspace belongs to the container user's subordinate uid, so the host user reads and removes it through `podman unshare`. */
const unshare = (...command: string[]) => runIn(["podman", "unshare", ...command]);

const INFRASTRUCTURE_FILES = ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf", "/etc/passwd", "/etc/group", "/run/.containerenv"];

const DEVICE_NODES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/random", "/dev/urandom"];

const CONTAINER_ONLY_FILESYSTEMS = ["overlay", "proc", "sysfs", "tmpfs", "devpts", "mqueue", "cgroup", "cgroup2"];

/** Mounts podman and crun make themselves: its generated /etc files, masked /proc and /sys paths, and the standard device nodes. */
const isPodmanInfrastructure = (mount: Mount): boolean =>
	mount.fstype === "devtmpfs"
		? mount.root === "/null" || DEVICE_NODES.includes(mount.mountpoint)
		: (INFRASTRUCTURE_FILES.includes(mount.mountpoint) && /\/overlay-containers\/[0-9a-f]{64}\/userdata\//.test(mount.root)) || (/^\/(proc|sys)\//.test(mount.mountpoint) && mount.root.endsWith("/crun/.empty-directory"));

describe.skipIf(skip !== null)(skip === null ? "a sandbox container through the launcher and the broker" : `a sandbox container [SKIPPED: ${skip}]`, () => {
	let runDir = "";
	let workspace = "";
	let socketPath = "";
	let tracePath = "";
	let hostListener: Bun.TCPSocketListener;
	let broker: Bun.Subprocess<"ignore", "pipe", "inherit">;
	let probed: Probed;

	beforeAll(async () => {
		runDir = mkdtempSync(join(tmpdir(), "sandbox-test-"));
		workspace = join(runDir, "workspace");
		socketPath = join(runDir, "control", "broker.sock");
		tracePath = join(runDir, "control", "trace.jsonl");
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		mkdirSync(workspace, { mode: 0o700 });
		mkdirSync(dirname(socketPath), { mode: 0o700 });
		copyFileSync(join(SANDBOX_DIR, "probe/probe.py"), join(workspace, "probe.py"));
		broker = Bun.spawn(cli("broker", "--socket", socketPath, "--trace", tracePath, "--run-id", "sandbox-test"), { cwd: SANDBOX_DIR, stdout: "pipe" });
		await broker.stdout.getReader().read();

		const ran = await runIn(cli("launch", "--workspace", workspace, "--socket", socketPath, "--image", IMAGE, "--", "python", "/work/probe.py", String(hostListener.port)));

		if (ran.code !== 0) throw new Error(`launch exited ${ran.code}: ${ran.stderr}`);
		probed = JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "");
	}, 120_000);

	afterAll(async () => {
		broker.kill();
		hostListener.stop(true);
		await unshare("rm", "-rf", runDir);
	});

	test("ping goes through the broker socket, and the broker refuses a request kind it does not have", () => {
		expect(probed.ping).toEqual({ id: "p", ok: true, result: { pong: true } });
		expect(probed.unknown_kind).toMatchObject({ ok: false, error: { code: "unknown-kind" } });
	});

	test("a log request lands in the trace file, which is outside the workspace and not in the container", () => {
		const lines = readFileSync(tracePath, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));

		expect(lines).toMatchObject([{ run: "sandbox-test", seq: 1, kind: "log", event: "probe.hello", fields: { uid: 1000 } }]);
		expect(probed.log).toEqual({ id: "l", ok: true, result: { seq: 1 } });
		expect(tracePath.startsWith(`${workspace}/`)).toBe(false);
		expect(probed.workspace_entries).not.toContain("trace.jsonl");
	});

	test("there is no network: only loopback exists, and neither the host's loopback nor an outside address answers", async () => {
		const reachableFromHost = await Bun.connect({ hostname: "127.0.0.1", port: hostListener.port, socket: { data: () => undefined } });

		reachableFromHost.end();
		expect(probed.interfaces).toEqual(["lo"]);
		expect(probed.connect_host_loopback).toBe(ECONNREFUSED);
		expect(probed.connect_outside).toBe(ENETUNREACH);
	});

	test("new user, mount and network namespaces, clone3 and mounts all fail with ENOSYS, while threads and subprocesses still work", () => {
		expect([probed.unshare_user, probed.unshare_mount, probed.unshare_net, probed.clone_newuser, probed.clone3, probed.mount_tmpfs]).toEqual(Array(6).fill(ENOSYS));
		expect(probed.thread_runs).toBe(true);
		expect(probed.subprocess_runs).toBe(true);
	});

	test("the program is not root, has no capabilities, cannot gain privileges, and runs under a seccomp filter", () => {
		expect([probed.uid, probed.gid, probed.groups]).toEqual([1000, 1000, [1000]]);
		expect(Number.parseInt(probed.cap_eff, 16)).toBe(0);
		expect(probed.no_new_privs).toBe("1");
		expect(probed.seccomp).toBe("2");
	});

	test("the workspace is writable from inside, and the file is on the host, owned by the container user's uid", async () => {
		expect(probed.workspace_write).toBeNull();
		expect((await unshare("cat", join(workspace, "probe-wrote.txt"))).stdout).toBe("written inside the container");
		expect((await unshare("stat", "-c", "%u:%g", join(workspace, "probe-wrote.txt"))).stdout.trim()).toBe("1000:1000");
	});

	test("the root filesystem is read-only", () => {
		expect(probed.root_write).toBe(EROFS);
	});

	test("nothing else from the host is mounted: only the workspace, the broker socket and what podman makes itself", () => {
		const hostBacked = probed.mounts.filter((mount) => !CONTAINER_ONLY_FILESYSTEMS.includes(mount.fstype) && !isPodmanInfrastructure(mount));

		expect(hostBacked.map((mount) => mount.mountpoint).sort()).toEqual(["/run/broker.sock", "/work"]);
		expect(hostBacked.find((mount) => mount.mountpoint === "/work")?.root.endsWith(`/${basename(runDir)}/workspace`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/run/broker.sock")?.root.endsWith(`/${basename(runDir)}/control/broker.sock`)).toBe(true);
	});
});

describe.skipIf(skip !== null)("the launcher's refusals, through its command line", () => {
	const launchWith = (containerHost: string) =>
		runIn(cli("launch", "--workspace", "/nonexistent/workspace", "--socket", "/nonexistent/broker.sock", "--image", IMAGE, "--", "true"), { ...podmanEnv(), CONTAINER_HOST: containerHost });

	test("a rootful CONTAINER_HOST is refused and nothing runs", async () => {
		const ran = await launchWith(`unix://${ROOTFUL_SOCKET}`);

		expect(ran.code).toBe(1);
		expect(ran.stderr).toContain(ROOTFUL_SOCKET);
		expect(ran.stdout).toBe("");
	});

	test("any other remote podman is refused too", async () => {
		const ran = await launchWith("unix:///nonexistent/user.sock");

		expect(ran.code).toBe(1);
		expect(ran.stdout).toBe("");
	});
});
