import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { Result } from "better-result";
import { checkPodman, launcherPodman, loadImage, refusalOfMapping, ROOTFUL_SOCKET, WORKSPACE_MOUNT } from "../src/launcher.ts";

const IMAGE = process.env.LAMO_SANDBOX_TEST_IMAGE ?? "docker.io/library/python:3.13-alpine";

const SANDBOX_DIR = join(import.meta.dir, "..");

type Mount = { root: string; mountpoint: string; options: string[]; fstype: string };

type Probed = {
	uid: number;
	gid: number;
	groups: number[];
	capabilities: Record<string, string>;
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
	clone_namespace_flags: Record<string, number | null>;
	denied_syscalls: Record<string, number | null>;
	clone3: number | null;
	mount_tmpfs: number | null;
	thread_runs: boolean;
	subprocess_runs: boolean;
	workspace_write: number | null;
	workspace_entries: string[];
	docs_write: number | null;
	docs_remove: number | null;
	docs_entries: string[];
	root_write: number | null;
	mounts: Mount[];
	proxy_env: string[];
	pids: number[];
	hostname: string;
	cgroup: string;
	env_names: string[];
	dev_entries: string[];
	etc_hosts: string;
	etc_passwd: string;
	uid_map: string;
	gid_map: string;
};

const HOST_UID = process.getuid?.() ?? -1;

const HOST_USER = { name: userInfo().username, uid: HOST_UID, gid: userInfo().gid };

/** What the launcher checks before it starts a container, checked again from inside: container uid and gid 1000 are subordinate ids of the host user, not its own. */
const mappingRefusals = (probed: Probed) => [refusalOfMapping("uid", probed.uid_map, readFileSync("/etc/subuid", "utf8"), HOST_USER), refusalOfMapping("gid", probed.gid_map, readFileSync("/etc/subgid", "utf8"), HOST_USER)];

const DOCS_TEXT = "the SDK documentation\n";

const ENOSYS = 38;

const EROFS = 30;

const ECONNREFUSED = 111;

const CLONE_NAMESPACE_FLAGS = ["CLONE_NEWNS", "CLONE_NEWCGROUP", "CLONE_NEWUTS", "CLONE_NEWIPC", "CLONE_NEWUSER", "CLONE_NEWPID", "CLONE_NEWNET"];

/** The calls of the profile's denied list that exist on 64-bit Linux; the probe calls each by number. */
const DENIED_SYSCALLS = ["unshare", "setns", "mount", "umount2", "pivot_root", "fsopen", "fsconfig", "fsmount", "fspick", "move_mount", "open_tree", "mount_setattr"];

const ENETUNREACH = 101;

const hostEnv = (): NodeJS.ProcessEnv => process.env;

/** Why these tests cannot run here, or null: podman or the image is missing. A podman the launcher refuses fails them instead, since that is the launcher's to explain. */
const skipReason = async (): Promise<string | null> => {
	const podman = Bun.which("podman", { PATH: hostEnv().PATH ?? "" });

	if (podman === null) return "podman is not on PATH";
	const image = Bun.spawn([podman, "image", "exists", IMAGE], { env: hostEnv(), stdout: "ignore", stderr: "ignore" });

	return (await image.exited) === 0 ? null : `image ${IMAGE} is not in podman's storage; run: podman pull ${IMAGE}`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED sandbox container tests: ${skip}`);

test.skipIf(skip !== null)("the launcher accepts this host's podman", async () => {
	const podman = await checkPodman(hostEnv());

	expect(podman.isErr() ? podman.error.message : null).toBeNull();
});

const runIn = async (command: string[], env: NodeJS.ProcessEnv = hostEnv()): Promise<{ code: number; stdout: string; stderr: string }> => {
	const proc = Bun.spawn(command, { cwd: SANDBOX_DIR, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { code, stdout, stderr };
};

const cli = (...args: string[]): string[] => [process.execPath, "src/cli.ts", ...args];

/** The first subordinate range /etc/subuid or /etc/subgid gives the host user. */
const subordinateRange = (file: string) => {
	const [, first, count] = readFileSync(file, "utf8").split("\n").map((line) => line.split(":")).find(([owner]) => owner === userInfo().username || owner === String(HOST_UID)) ?? [];

	return { first: Number(first), count: Number(count) };
};

/**
 * A process in a new user and mount namespace whose uid and gid 1000 are the host user's own uid and group, with the rest subordinate, as a planted pause process would have.
 * shadow's newuidmap lets a user map their own ids. The caller kills it.
 */
const hostMappedNamespace = async (): Promise<Bun.Subprocess> => {
	const holder = Bun.spawn(["unshare", "--user", "--mount", "sleep", "infinity"]);

	while (readFileSync(`/proc/${holder.pid}/comm`, "utf8").trim() !== "sleep") await Bun.sleep(10);

	for (const [tool, file, own] of [["newuidmap", "/etc/subuid", HOST_UID], ["newgidmap", "/etc/subgid", userInfo().gid]] as const) {
		const { first, count } = subordinateRange(file);
		const mapped = await runIn([tool, String(holder.pid), "0", String(first), "1000", "1000", String(own), "1", "1001", String(first + 1000), String(count - 1000)]);

		if (mapped.code !== 0) throw new Error(`${tool} exited ${mapped.code}: ${mapped.stderr}`);
	}

	return holder;
};

/** A runtime directory, as podman lays it out, whose pause.pid names a process in a namespace that maps uid 1000 onto the host user. */
const plantPauseProcess = async (runtimeDir: string): Promise<Bun.Subprocess> => {
	const holder = await hostMappedNamespace();

	mkdirSync(join(runtimeDir, "libpod", "tmp"), { recursive: true, mode: 0o700 });
	writeFileSync(join(runtimeDir, "libpod", "tmp", "pause.pid"), String(holder.pid));

	return holder;
};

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

const hostBackedMounts = (probed: Probed): Mount[] => probed.mounts.filter((mount) => !CONTAINER_ONLY_FILESYSTEMS.includes(mount.fstype) && !isPodmanInfrastructure(mount));

type Run = { dir: string; workspace: string; docs: string; socketPath: string; tracePath: string; broker: Bun.Subprocess<"ignore", "pipe", "inherit">; probed: Probed; startedAt: number };

const stopRun = async (run: Pick<Run, "broker" | "dir">): Promise<void> => {
	run.broker.kill();
	await unshare("rm", "-rf", run.dir);
};

/** One run: a broker, then a container through the launcher, started with `env` as the launcher's environment, and what the probe in it reported. `interpreter` names the probe's python inside the workspace, as a symlink, when the command's name matters. */
const startRun = async (hostPort: number, env: NodeJS.ProcessEnv, { image = IMAGE, interpreter }: { image?: string; interpreter?: string } = {}): Promise<Run> => {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-test-"));
	const workspace = join(dir, "workspace");
	const docs = join(dir, "docs");
	const socketPath = join(dir, "control", "broker.sock");
	const tracePath = join(dir, "control", "trace.jsonl");

	mkdirSync(workspace, { mode: 0o700 });
	mkdirSync(docs);
	chmodSync(docs, 0o755);
	writeFileSync(join(docs, "README.md"), DOCS_TEXT, { mode: 0o644 });
	mkdirSync(dirname(socketPath), { mode: 0o700 });
	copyFileSync(join(SANDBOX_DIR, "probe/probe.py"), join(workspace, "probe.py"));

	if (interpreter !== undefined) symlinkSync("/usr/local/bin/python3", join(workspace, interpreter));
	const broker = Bun.spawn(cli("broker", "--workspace", workspace, "--socket", socketPath, "--trace", tracePath, "--run-id", "sandbox-test"), { cwd: SANDBOX_DIR, stdout: "pipe" });

	await broker.stdout.getReader().read();

	const startedAt = Math.floor(Date.now() / 1000);
	const ran = await runIn(cli("launch", "--workspace-root", dir, "--workspace", workspace, "--docs", docs, "--socket", socketPath, "--image", image, "--", interpreter === undefined ? "python" : `${WORKSPACE_MOUNT}/${interpreter}`, "/work/probe.py", String(hostPort)), env);
	const run = { dir, workspace, docs, socketPath, tracePath, broker };

	if (ran.code !== 0) {
		await stopRun(run);
		throw new Error(`launch exited ${ran.code}: ${ran.stderr}`);
	}

	return { ...run, startedAt, probed: JSON.parse(ran.stdout.trim().split("\n").at(-1) ?? "") };
};

describe.skipIf(skip !== null)(skip === null ? "a sandbox container through the launcher and the broker" : `a sandbox container [SKIPPED: ${skip}]`, () => {
	let runDir = "";
	let workspace = "";
	let tracePath = "";
	let hostListener: Bun.TCPSocketListener;
	let run: Run;
	let probed: Probed;

	beforeAll(async () => {
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		run = await startRun(hostListener.port, hostEnv());
		({ dir: runDir, workspace, tracePath, probed } = run);
	}, 120_000);

	afterAll(async () => {
		hostListener.stop(true);
		await stopRun(run);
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
		expect([probed.unshare_user, probed.unshare_mount, probed.unshare_net, probed.clone3, probed.mount_tmpfs]).toEqual(Array(5).fill(ENOSYS));
		expect(probed.thread_runs).toBe(true);
		expect(probed.subprocess_runs).toBe(true);
	});

	test.each(CLONE_NAMESPACE_FLAGS)("clone with %s fails with ENOSYS", (name) => {
		expect(probed.clone_namespace_flags[name]).toBe(ENOSYS);
	});

	test.each(DENIED_SYSCALLS)("%s fails with ENOSYS", (name) => {
		expect(probed.denied_syscalls[name]).toBe(ENOSYS);
	});

	test("the program is not root, has no capabilities, cannot gain privileges, and runs under a seccomp filter", () => {
		expect([probed.uid, probed.gid, probed.groups]).toEqual([1000, 1000, [1000]]);
		expect(mappingRefusals(probed)).toEqual([null, null]);
		expect(probed.capabilities).toEqual(Object.fromEntries(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].map((set) => [set, "0000000000000000"])));
		expect(probed.no_new_privs).toBe("1");
		expect(probed.seccomp).toBe("2");
	});

	test("the workspace is writable from inside, and the file is on the host, owned by the container user's uid", async () => {
		expect(probed.workspace_write).toBeNull();
		expect((await unshare("cat", join(workspace, "probe-wrote.txt"))).stdout).toBe("written inside the container");
		expect((await unshare("stat", "-c", "%u:%g", join(workspace, "probe-wrote.txt"))).stdout.trim()).toBe("1000:1000");
	});

	test("the container's /etc/hosts and /etc/passwd name neither the host, a host address nor the host user", () => {
		const hosts = probed.etc_hosts.split("\n").map((line) => line.replace(/#.*/, "").trim().split(/\s+/)).filter((fields) => fields[0] !== "");
		const passwd = probed.etc_passwd.split("\n").map((line) => line.split(":"));

		expect(hosts.flatMap((fields) => fields.slice(1))).not.toContain(hostname());
		expect(hosts.map(([address]) => address).filter((address) => !(address?.startsWith("127.") || address === "::1"))).toEqual([]);
		expect(passwd.map(([name]) => name)).not.toContain(userInfo().username);
		expect(passwd.map((fields) => fields[5])).not.toContain(userInfo().homedir);
	});

	test.skipIf(Bun.which("journalctl") === null)("what the program prints reaches the launcher and not the host's journal", async () => {
		const journal = await runIn(["journalctl", "--quiet", "--output=cat", `--since=@${run.startedAt}`, `_UID=${HOST_UID}`]);

		expect(journal.stdout.includes(basename(runDir))).toBe(false);
	});

	test("the root filesystem is read-only", () => {
		expect(probed.root_write).toBe(EROFS);
	});

	test("the docs can be read from inside but not written, changed or removed, and stay as they were on the host", () => {
		expect(probed.docs_entries).toEqual(["README.md"]);
		expect([probed.docs_write, probed.docs_remove]).toEqual([EROFS, EROFS]);
		expect(probed.mounts.find((mount) => mount.mountpoint === "/docs")?.options).toContain("ro");
		expect(readdirSync(run.docs)).toEqual(["README.md"]);
		expect(readFileSync(join(run.docs, "README.md"), "utf8")).toBe(DOCS_TEXT);
	});

	test("nothing else from the host is mounted: only the workspace, the docs, the broker socket and what podman makes itself", () => {
		const hostBacked = hostBackedMounts(probed);

		expect(hostBacked.map((mount) => mount.mountpoint).sort()).toEqual(["/docs", "/run/broker.sock", "/work"]);
		expect(hostBacked.find((mount) => mount.mountpoint === "/docs")?.root.endsWith(`/${basename(runDir)}/docs`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/work")?.root.endsWith(`/${basename(runDir)}/workspace`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/run/broker.sock")?.root.endsWith(`/${basename(runDir)}/control/broker.sock`)).toBe(true);
	});
});

describe.skipIf(skip !== null)("a caller's environment cannot change the container", () => {
	let configHome = "";
	let runtimeDir = "";
	let planted: Bun.Subprocess;
	let hostListener: Bun.TCPSocketListener;
	let run: Run;

	beforeAll(async () => {
		configHome = mkdtempSync(join(tmpdir(), "sandbox-config-"));
		runtimeDir = mkdtempSync(join(tmpdir(), "sandbox-runtime-"));
		planted = await plantPauseProcess(runtimeDir);
		mkdirSync(join(configHome, "containers"));
		writeFileSync(join(configHome, "containers", "containers.conf"), '[containers]\nuserns = "host"\npidns = "host"\nipcns = "host"\nutsns = "host"\ncgroupns = "host"\n');
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		run = await startRun(hostListener.port, {
			...hostEnv(),
			PODMAN_USERNS: "keep-id",
			CONTAINER_HOST: "unix:///nonexistent/user.sock",
			CONTAINER_CONNECTION: "nonexistent",
			HTTP_PROXY: "http://user:secret@x",
			https_proxy: "http://user:secret@x",
			XDG_CONFIG_HOME: configHome,
			XDG_RUNTIME_DIR: runtimeDir,
		});
	}, 120_000);

	afterAll(async () => {
		hostListener?.stop(true);

		if (run !== undefined) await stopRun(run);
		planted?.kill();
		rmSync(configHome, { recursive: true, force: true });
		await unshare("rm", "-rf", runtimeDir);
	});

	test("the program is uid 1000 and that uid maps to a subordinate host uid, not the host user, whatever PODMAN_USERNS or a pause process under the caller's XDG_RUNTIME_DIR says", () => {
		expect(run.probed.uid).toBe(1000);
		expect(mappingRefusals(run.probed)).toEqual([null, null]);
		expect(statSync(run.workspace).uid).not.toBe(HOST_UID);
	});

	test("no proxy variable reaches the container", () => {
		expect(run.probed.proxy_env).toEqual([]);
	});

	test("the pid, uts and cgroup namespaces are the container's own, whatever containers.conf says", () => {
		expect(run.probed.pids.length).toBeLessThan(10);
		expect(run.probed.hostname).not.toBe(hostname());
		expect(run.probed.cgroup).toBe("0::/\n");
	});
});

describe.skipIf(skip !== null)("a pause process planted in the launcher's own state", () => {
	let state = "";
	let planted: Bun.Subprocess;

	beforeAll(async () => {
		state = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-state-"));
		chmodSync(state, 0o700);
		planted = await plantPauseProcess(join(state, "run"));
	});

	afterAll(async () => {
		planted?.kill();
		await unshare("rm", "-rf", state);
	});

	test("makes the launcher refuse, because uid 1000 would be the host user", async () => {
		const refused = await checkPodman(hostEnv(), state);

		expect(refused.isErr() && refused.error.message).toContain(`container uid 1000 maps to host uid ${HOST_UID}`);
	});
});

/** A new launcher state directory, which gets a store and a pause process of its own on first use. */
const freshState = (): string => {
	const state = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-state-"));

	chmodSync(state, 0o700);

	return state;
};

/** Stop the pause process podman started for `state`, if it is still there, and remove the state with the subordinate-owned files in its store. */
const removeState = async (state: string): Promise<void> => {
	const pauseFile = join(state, "run", "libpod", "tmp", "pause.pid");

	if (existsSync(pauseFile)) Result.try(() => process.kill(Number(readFileSync(pauseFile, "utf8"))));
	await unshare("rm", "-rf", state);
};

describe.skipIf(skip !== null)("loading an image", () => {
	let state = "";
	let tarball = "";

	beforeAll(async () => {
		state = freshState();
		tarball = join(state, "image.tar");
		(await launcherPodman(["save", "--output", tarball, IMAGE])).unwrap();
	}, 120_000);

	afterAll(() => removeState(state));

	test("puts the images of a tarball from podman save into the store the launcher runs images from", async () => {
		const loaded = await loadImage(tarball, hostEnv(), state);

		expect(loaded.isErr() ? loaded.error.message : null).toBeNull();
		expect((await launcherPodman(["image", "exists", IMAGE], hostEnv(), state)).isOk()).toBe(true);
	}, 120_000);
});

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
	writeFileSync(join(hooks, "touch.json"), JSON.stringify({ version: "1.0.0", hook: { path: "/bin/sh", args: ["sh", "-c", `echo ran > ${marker}`] }, when: { always: true }, stages: ["prestart", "createRuntime"] }));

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

		expect(hostBackedMounts(probed).map((mount) => mount.mountpoint).sort()).toEqual(["/docs", "/run/broker.sock", "/work"]);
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
		const built = await runIn(["podman", "build", "--quiet", "--pull=never", "--network=none", "--format=docker", "--tag", HEALTHCHECK_IMAGE, context]);

		if (built.code !== 0) throw new Error(`podman build exited ${built.code}: ${built.stderr}`);
		hostListener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
		run = await startRun(hostListener.port, hostEnv(), { image: HEALTHCHECK_IMAGE });
	}, 240_000);

	afterAll(async () => {
		hostListener?.stop(true);

		if (run !== undefined) await stopRun(run);
		await runIn(["podman", "rmi", "--force", HEALTHCHECK_IMAGE]);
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
	const launchArgs = (...more: string[]) => cli("launch", "--workspace-root", root, "--docs", join(scratch, "docs"), "--socket", socketPath, "--image", IMAGE, ...more, "--", "true");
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

		const ran = await runIn(cli("launch", "--workspace-root", root, "--workspace", workspace, "--docs", join(scratch, "docs"), "--socket", file, "--image", IMAGE, "--", "true"));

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
		const ran = await runIn(cli("launch", "--workspace-root", root, "--workspace", workspace, "--docs", join(scratch, "docs"), "--socket", socketPath, "--image", `127.0.0.1:${registry.port}/sandbox/absent:1`, "--", "true"));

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
