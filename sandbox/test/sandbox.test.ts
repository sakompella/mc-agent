import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { Result } from "better-result";
import { readTrace, runIn, SANDBOX_DIR, type SimRun, simRun, statePodman } from "./support.ts";
import {
	unshare as launcherUnshare,
	pinnedPodman,
	brokerSocketAt,
	checkPodman,
	hostPath,
	imageRef,
	inspectImage,
	launch,
	loadImage,
	refusalOfMapping,
	ROOTFUL_SOCKET,
	stateDirAt,
	WORKSPACE_MOUNT,
	workspaceUnder,
} from "../src/launcher.ts";
import { checkoutImageInputs } from "../src/image-inputs.ts";
import { LIBRARY_STORE, libraryBundle } from "../src/runtime.ts";

const IMAGE = process.env.LAMO_SANDBOX_TEST_IMAGE ?? "localhost/lamo-sandbox-probe:latest";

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
	tmp_file: { content: string; uid: number };
	tmp_mode: number;
	workspace_write: number | null;
	workspace_entries: string[];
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
const mappingRefusals = (probed: Probed) => [
	refusalOfMapping("uid", probed.uid_map, readFileSync("/etc/subuid", "utf8"), HOST_USER),
	refusalOfMapping("gid", probed.gid_map, readFileSync("/etc/subgid", "utf8"), HOST_USER),
];

const ENOSYS = 38;

const EROFS = 30;

const ECONNREFUSED = 111;

const CLONE_NAMESPACE_FLAGS = ["CLONE_NEWNS", "CLONE_NEWCGROUP", "CLONE_NEWUTS", "CLONE_NEWIPC", "CLONE_NEWUSER", "CLONE_NEWPID", "CLONE_NEWNET"];

/** The calls of the profile's denied list that exist on 64-bit Linux; the probe calls each by number. */
const DENIED_SYSCALLS = ["unshare", "setns", "mount", "umount2", "pivot_root", "fsopen", "fsconfig", "fsmount", "fspick", "move_mount", "open_tree", "mount_setattr"];

const ENETUNREACH = 101;

const hostEnv = (): NodeJS.ProcessEnv => process.env;

/** `statePodman`, failing unless podman exits 0. */
const statePodmanOk = async (args: string[], state?: string): Promise<void> => {
	const ran = await statePodman(args, state);

	if (ran.code !== 0) throw new Error(`podman ${args.join(" ")} exited ${ran.code}: ${ran.stderr}`);
};

/** Why these tests cannot run here, or null: podman is missing, or the image is not in the launcher's store. A podman the launcher refuses fails them instead, since that is the launcher's to explain. */
const skipReason = async (): Promise<string | null> => {
	if (pinnedPodman().isErr()) return "the pinned Podman binary is unavailable; run inside nix develop";

	if ((await checkPodman(hostEnv())).isErr()) return null;

	return (await statePodman(["image", "exists", IMAGE])).code === 0 ? null : `image ${IMAGE} is not in the launcher's store; build and load it as described in sandbox/README.md`;
};

const skip = await skipReason();

if (skip !== null) console.warn(`SKIPPED sandbox container tests: ${skip}`);

test.skipIf(skip !== null)("the launcher accepts this host's podman", async () => {
	const podman = await checkPodman(hostEnv());

	expect(podman.isErr() ? podman.error.message : null).toBeNull();
});

test.skipIf(skip !== null)("the launcher ignores a different Podman earlier on PATH", async () => {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-path-"));

	try {
		writeFileSync(join(dir, "podman"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
		const podman = await checkPodman({ ...hostEnv(), PATH: `${dir}:${process.env.PATH}` });

		expect(podman.unwrap()).toBe(pinnedPodman().unwrap());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test.skipIf(skip !== null)("an image reference resolves to the id of the image the store holds under it, carrying the checkout's inputs label, and a reference to no image is refused", async () => {
	const listed = (await statePodman(["images", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"])).stdout.split("\n").map((line) => line.split(" "));
	const resolved = await inspectImage(imageRef(IMAGE).unwrap(), hostEnv());

	expect(resolved.isOk() ? `sha256:${resolved.value.id}` : resolved.error.message).toBe(listed.find(([name]) => name === IMAGE)?.[1] ?? "not listed");
	expect(resolved.isOk() && resolved.value.inputs).toBe(checkoutImageInputs());
	expect((await inspectImage(imageRef("localhost/no-such-image:1").unwrap(), hostEnv())).isErr()).toBe(true);
});

const cli = (...args: string[]): string[] => [process.execPath, "src/cli.ts", ...args];

/** The first subordinate range /etc/subuid or /etc/subgid gives the host user. */
const subordinateRange = (file: string) => {
	const [, first, count] =
		readFileSync(file, "utf8")
			.split("\n")
			.map((line) => line.split(":"))
			.find(([owner]) => owner === userInfo().username || owner === String(HOST_UID)) ?? [];

	return { first: Number(first), count: Number(count) };
};

type HostIds = { readonly uid: boolean; readonly gid: boolean };

/**
 * A process in a new user and mount namespace whose uid and gid 1000 are, where `onHost` says so, the host user's own uid and group, as a planted pause process would have.
 * Where it does not, the map is the one podman makes: 0 is the host user and every other id subordinate.
 * shadow's newuidmap lets a user map their own ids. The caller kills it.
 */
const hostMappedNamespace = async (onHost: HostIds): Promise<Bun.Subprocess> => {
	const holder = Bun.spawn(["unshare", "--user", "--mount", "sleep", "infinity"]);

	while (readFileSync(`/proc/${holder.pid}/comm`, "utf8").trim() !== "sleep") await Bun.sleep(10);

	for (const [kind, tool, file, own] of [
		["uid", "newuidmap", "/etc/subuid", HOST_UID],
		["gid", "newgidmap", "/etc/subgid", userInfo().gid],
	] as const) {
		const { first, count } = subordinateRange(file);
		const map = onHost[kind] ? [0, first, 1000, 1000, own, 1, 1001, first + 1000, count - 1000] : [0, own, 1, 1, first, count];
		const mapped = await runIn([tool, String(holder.pid), ...map.map(String)]);

		if (mapped.code !== 0) throw new Error(`${tool} exited ${mapped.code}: ${mapped.stderr}`);
	}

	return holder;
};

/** A runtime directory, as podman lays it out, whose pause.pid names a process in a namespace that maps uid or gid 1000, as `onHost` says, onto the host user. */
const plantPauseProcess = async (runtimeDir: string, onHost: HostIds = { uid: true, gid: true }): Promise<Bun.Subprocess> => {
	const holder = await hostMappedNamespace(onHost);

	mkdirSync(join(runtimeDir, "libpod", "tmp"), { recursive: true, mode: 0o700 });
	writeFileSync(join(runtimeDir, "libpod", "tmp", "pause.pid"), String(holder.pid));

	return holder;
};

/** The workspace belongs to the container user's subordinate uid, so the host user reads and removes it through `podman unshare`. */
const unshare = async (...command: string[]): Promise<string> => (await launcherUnshare(command)).unwrap();

const INFRASTRUCTURE_FILES = ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf", "/etc/passwd", "/etc/group", "/run/.containerenv"];

const DEVICE_NODES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/random", "/dev/urandom"];

const CONTAINER_ONLY_FILESYSTEMS = ["overlay", "proc", "sysfs", "tmpfs", "devpts", "mqueue", "cgroup", "cgroup2"];

/** Mounts podman and crun make themselves: its generated /etc files, masked /proc and /sys paths, and the standard device nodes. */
const isPodmanInfrastructure = (mount: Mount): boolean =>
	mount.fstype === "devtmpfs"
		? mount.root === "/null" || DEVICE_NODES.includes(mount.mountpoint)
		: (INFRASTRUCTURE_FILES.includes(mount.mountpoint) && /\/overlay-containers\/[0-9a-f]{64}\/userdata\//.test(mount.root)) ||
			(/^\/(proc|sys)\//.test(mount.mountpoint) && mount.root.endsWith("/crun/.empty-directory"));

/**
 * A filesystem the container made for itself is mounted whole, so its root is "/". A bind of a directory of a host tmpfs (a test run's TMPDIR on a host whose /tmp is tmpfs) also reports `tmpfs`, but its root is the directory's path in that tmpfs,
 * so it is host-backed and the allowlist must name it.
 */
const isContainerOnly = (mount: Mount): boolean => CONTAINER_ONLY_FILESYSTEMS.includes(mount.fstype) && (mount.fstype !== "tmpfs" || mount.root === "/");

const hostBackedMounts = (probed: Probed): Mount[] => probed.mounts.filter((mount) => !isContainerOnly(mount) && !isPodmanInfrastructure(mount));

type Run = { dir: string; workspace: string; sdk: string; libraries: string; socketPath: string; tracePath: string; broker: SimRun; probed: Probed; startedAt: number };

const stopRun = async (run: Pick<Run, "broker" | "dir">): Promise<void> => {
	await unshare("rm", "-rf", run.dir);
	await run.broker.stop();
};

/** A directory the container user, a subordinate uid, can read: mode 0755, its files 0644. */
const readableDir = (dir: string, files: Record<string, string>): void => {
	mkdirSync(dir);
	chmodSync(dir, 0o755);

	for (const [name, text] of Object.entries(files)) {
		writeFileSync(join(dir, name), text);
		chmodSync(join(dir, name), 0o644);
	}
};

/** One run: a broker on the game simulator, then a container through the launcher, started with `env` as the launcher's environment, and what the probe in it reported. `interpreter` names the probe's python inside the workspace, as a symlink, when the command's name matters. */
const startRun = async (hostPort: number, env: NodeJS.ProcessEnv, { image = IMAGE, interpreter }: { image?: string; interpreter?: string } = {}): Promise<Run> => {
	const broker = await simRun();
	const { root: dir, layout } = broker;
	const { workspace, socket: socketPath, trace: tracePath } = layout;
	const sdk = join(dir, "sdk");
	const libraries = libraryBundle(join(dir, LIBRARY_STORE)).path;

	readableDir(sdk, { "package.json": "{}\n" });
	copyFileSync(join(SANDBOX_DIR, "probe/probe.py"), join(workspace, "probe.py"));

	if (interpreter !== undefined) symlinkSync("/bin/python3", join(workspace, interpreter));

	const startedAt = Math.floor(Date.now() / 1000);

	const ran = await runIn(
		cli(
			"launch",
			"--workspace-root",
			dir,
			"--workspace",
			workspace,
			"--sdk",
			sdk,
			"--libraries",
			libraries,
			"--socket",
			socketPath,
			"--image",
			image,
			"--",
			interpreter === undefined ? "python" : `${WORKSPACE_MOUNT}/${interpreter}`,
			"/work/probe.py",
			String(hostPort),
		),
		env,
	);

	const run = { dir, workspace, sdk, libraries, socketPath, tracePath, broker };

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

	test("the runtime image runs bash, coreutils, findutils, grep, sed and procps", async () => {
		const ran = await runIn(
			cli(
				"launch",
				"--workspace-root",
				run.dir,
				"--workspace",
				run.workspace,
				"--sdk",
				run.sdk,
				"--libraries",
				run.libraries,
				"--socket",
				run.socketPath,
				"--image",
				process.env.LAMO_SANDBOX_BUN_IMAGE ?? "localhost/lamo-sandbox:latest",
				"--",
				"bash",
				"-c",
				"set -euo pipefail; printf 'shell tools\\n' > /tmp/tools; cat /tmp/tools | grep shell | sed 's/shell/available/'; find /tmp -maxdepth 1 -name tools; ps -o comm= -p $$; sleep 30 & child=$!; pkill -TERM -P $$; wait \"$child\" || test \"$?\" -eq 143",
			),
		);

		expect(ran.code).toBe(0);
		expect(ran.stdout.trim().split("\n")).toEqual(["available tools", "/tmp/tools", "bash"]);
	});

	test("ping goes through the broker socket, and the broker refuses a request kind it does not have", () => {
		expect(probed.ping).toEqual({ id: "p", ok: true, result: { pong: true } });
		expect(probed.unknown_kind).toMatchObject({ ok: false, error: { code: "unknown-kind" } });
	});

	test("a log before hello is refused, and the refusal lands in the trace file, which is outside the workspace and not in the container", () => {
		expect(probed.log).toMatchObject({ id: "l", ok: false, error: { code: "not-bound" } });
		expect(readTrace(tracePath).filter((line) => line.name === "log")).toMatchObject([{ run: "run-1", execution: null, status: "refused", attrs: { code: "not-bound" } }]);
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
		expect(await unshare("cat", join(workspace, "probe-wrote.txt"))).toBe("written inside the container");
		expect((await unshare("stat", "-c", "%u:%g", join(workspace, "probe-wrote.txt"))).trim()).toBe("1000:1000");
	});

	test("the container's /etc/hosts and /etc/passwd name neither the host, a host address nor the host user", () => {
		const hosts = probed.etc_hosts
			.split("\n")
			.map((line) => line.replace(/#.*/, "").trim().split(/\s+/))
			.filter((fields) => fields[0] !== "");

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

	test("/tmp accepts a temporary file owned by the sandbox user and has sticky world-writable permissions", () => {
		expect(probed.tmp_file).toEqual({ content: "temporary file", uid: 1000 });
		expect(probed.tmp_mode).toBe(0o1777);
	});

	test("the root filesystem is read-only", () => {
		expect(probed.root_write).toBe(EROFS);
	});

	test("only workspace, SDK, its libraries, broker socket, read-only start gate and Podman infrastructure are mounted", () => {
		const hostBacked = hostBackedMounts(probed);

		expect(hostBacked.map((mount) => mount.mountpoint).sort()).toEqual(["/node_modules", "/node_modules/mcsdk", "/run/broker.sock", "/run/launcher", "/work"]);
		expect(hostBacked.find((mount) => mount.mountpoint === "/node_modules")?.options).toContain("ro");
		expect(hostBacked.find((mount) => mount.mountpoint === "/node_modules/mcsdk")?.options).toContain("ro");
		expect(hostBacked.find((mount) => mount.mountpoint === "/run/launcher")?.options).toContain("ro");
		expect(hostBacked.find((mount) => mount.mountpoint === "/run/launcher")?.root).toMatch(/\/config-[^/]+\/gate$/);
		expect(hostBacked.find((mount) => mount.mountpoint === "/node_modules/mcsdk")?.root.endsWith(`/${basename(runDir)}/sdk`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/node_modules")?.root.endsWith(`/${basename(runDir)}/${LIBRARY_STORE}/${basename(run.libraries)}`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/work")?.root.endsWith(`/${basename(runDir)}/run-1/workspace`)).toBe(true);
		expect(hostBacked.find((mount) => mount.mountpoint === "/run/broker.sock")?.root.endsWith(`/${basename(runDir)}/run-1/control/broker.sock`)).toBe(true);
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
	const states: string[] = [];
	const planted: Bun.Subprocess[] = [];

	/** A launcher state whose runtime directory names a planted pause process. */
	const plantedState = async (onHost: HostIds): Promise<string> => {
		const state = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-state-"));

		chmodSync(state, 0o700);
		states.push(state);
		planted.push(await plantPauseProcess(join(state, "run"), onHost));

		return state;
	};

	afterAll(async () => {
		for (const holder of planted) holder.kill();

		for (const state of states) await unshare("rm", "-rf", state);
	});

	test("makes the launcher refuse, because uid 1000 would be the host user", async () => {
		const refused = await checkPodman(hostEnv(), await plantedState({ uid: true, gid: true }));

		expect(refused.isErr() && refused.error.message).toContain(`container uid 1000 maps to host uid ${HOST_UID}`);
	});

	test("makes the launcher refuse when only gid 1000 would be the host user's group", async () => {
		const refused = await checkPodman(hostEnv(), await plantedState({ uid: false, gid: true }));

		expect(refused.isErr() && refused.error.message).toContain(`container gid 1000 maps to host gid ${userInfo().gid}`);
	});
});

describe.skipIf(skip !== null)("a launcher state directory of another user", () => {
	let scratch = "";

	beforeAll(async () => {
		scratch = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-foreign-"));
		mkdirSync(join(scratch, "state"), { mode: 0o700 });
		chmodSync(join(scratch, "state"), 0o700);
		await unshare("chown", "1:1", join(scratch, "state"));
	});

	afterAll(() => unshare("rm", "-rf", scratch));

	test("is refused because it is not this user's, even closed to everyone else", () => {
		const refused = stateDirAt(join(scratch, "state"));

		expect(statSync(join(scratch, "state")).uid).not.toBe(HOST_UID);
		expect(refused.isErr() && refused.error.message).toContain("must be a directory of this user");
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
		await statePodmanOk(["save", "--output", tarball, IMAGE]);
	}, 120_000);

	afterAll(() => removeState(state));

	test("puts the images of a tarball from podman save into the store the launcher runs images from", async () => {
		const loaded = await loadImage(tarball, hostEnv(), state);

		expect(loaded.isErr() ? loaded.error.message : null).toBeNull();
		expect((await statePodman(["image", "exists", IMAGE], state)).code).toBe(0);
	}, 120_000);
});

describe.skipIf(skip !== null)("a store directory that group and others can write", () => {
	const states: string[] = [];

	afterAll(async () => {
		for (const state of states) await removeState(state);
	});

	for (const [role, dir] of [
		["graphroot", "storage"],
		["runroot", join("run", "containers")],
	] as const) {
		test(`as the ${role} makes the launcher refuse`, async () => {
			const state = freshState();

			states.push(state);
			(await checkPodman(hostEnv(), state)).unwrap();
			chmodSync(join(state, dir), 0o777);
			const refused = await checkPodman(hostEnv(), state);

			expect(refused.isErr() && refused.error.message).toContain(`store directory ${join(state, dir)}`);
		}, 60_000);
	}
});

type ScratchPodman = { readonly graphRoot: string; readonly runRoot: string; readonly database: string; readonly runtimeDir?: string };

/** Plain podman, with the store and database given and none of the launcher's checks, run in `dir`, where its config files go. */
const scratchPodman = async (dir: string, { graphRoot, runRoot, database, runtimeDir }: ScratchPodman, ...args: string[]): Promise<string> => {
	writeFileSync(join(dir, "storage.conf"), `[storage]\ndriver = "overlay"\ngraphroot = ${JSON.stringify(graphRoot)}\nrunroot = ${JSON.stringify(runRoot)}\n`);
	writeFileSync(join(dir, "containers.conf"), `[engine]\nstatic_dir = ${JSON.stringify(database)}\n`);
	const runtime = runtimeDir === undefined ? {} : { XDG_RUNTIME_DIR: runtimeDir };
	const ran = await runIn([pinnedPodman().unwrap(), ...args], { ...hostEnv(), ...runtime, CONTAINERS_CONF: join(dir, "containers.conf"), CONTAINERS_STORAGE_CONF: join(dir, "storage.conf") });

	if (ran.code !== 0) throw new Error(`podman ${args.join(" ")} exited ${ran.code}: ${ran.stderr}`);

	return ran.stdout.trim();
};

describe.skipIf(skip !== null)("an image store the launcher does not own", () => {
	const CRAFTED_IMAGE = "localhost/sandbox-test-crafted:1";
	const SECRET = "a host file behind a 0700 parent\n";
	let scratch = "";
	let dataHome = "";
	let graphRoot = "";
	let socket: Bun.UnixSocketListener<undefined>;
	const states: string[] = [];

	/**
	 * A store at `XDG_DATA_HOME` in `scratch`, as a caller could name it, holding an image whose top layer is a symlink to a host directory.
	 * The directory, readable by others, sits in a 0700 one, so only the host user could read it, unless podman mounts it.
	 */
	beforeAll(async () => {
		scratch = mkdtempSync(join(realpathSync(tmpdir()), "sandbox-store-"));
		dataHome = join(scratch, "data");
		graphRoot = join(dataHome, "containers", "storage");
		const victim = join(scratch, "home", "victim");
		const context = join(scratch, "context");
		const crafting = { graphRoot, runRoot: join(scratch, "runroot"), database: join(scratch, "libpod") };

		mkdirSync(victim, { recursive: true });
		chmodSync(dirname(victim), 0o700);
		chmodSync(victim, 0o755);
		writeFileSync(join(victim, "secret.txt"), SECRET);
		chmodSync(join(victim, "secret.txt"), 0o644);
		mkdirSync(context);
		writeFileSync(join(context, "marker"), "marker\n");
		writeFileSync(join(context, "Containerfile"), `FROM ${IMAGE}\nCOPY marker /marker\n`);
		await statePodmanOk(["save", "--output", join(scratch, "image.tar"), IMAGE]);
		await scratchPodman(scratch, crafting, "load", "--quiet", "--input", join(scratch, "image.tar"));
		await scratchPodman(scratch, crafting, "build", "--quiet", "--pull=never", "--network=none", "--tag", CRAFTED_IMAGE, context);
		const topLayer = await scratchPodman(scratch, crafting, "image", "inspect", "--format", "{{.GraphDriver.Data.UpperDir}}", CRAFTED_IMAGE);

		await unshare("rm", "-rf", topLayer);
		symlinkSync(victim, topLayer);
		mkdirSync(join(scratch, "runs", "workspace"), { recursive: true });
		mkdirSync(join(scratch, "empty"));
		socket = Bun.listen({ unix: join(scratch, "broker.sock"), socket: { data: () => undefined } });
	}, 240_000);

	afterAll(async () => {
		socket?.stop(true);

		for (const state of states) await removeState(state);
		await unshare("rm", "-rf", scratch);
	});

	const newState = (): string => {
		const state = freshState();

		states.push(state);

		return state;
	};

	test("named by the caller's XDG_DATA_HOME, is not used: its image is not found, and the host file stays unread", async () => {
		const spec = {
			workspace: workspaceUnder(join(scratch, "runs"), join(scratch, "runs", "workspace")).unwrap(),
			sdk: hostPath(join(scratch, "empty")).unwrap(),
			libraries: hostPath(join(scratch, "empty")).unwrap(),
			brokerSocket: brokerSocketAt(join(scratch, "broker.sock")).unwrap(),
			interactive: false,
			image: imageRef(CRAFTED_IMAGE).unwrap(),
			command: ["cat", "/secret.txt"],
		};

		const result = await launch(spec, "pipe", { ...hostEnv(), XDG_DATA_HOME: dataHome }, newState());

		expect(result.isErr()).toBe(true);

		if (result.isErr()) {
			expect(result.error.message).toContain("podman exited 125");
			expect(result.error.message).toContain("image not known");
			expect(result.error.message).not.toContain(SECRET.trim());
		}
	}, 120_000);

	test("linked in as the launcher's store makes the launcher refuse", async () => {
		const state = newState();

		symlinkSync(graphRoot, join(state, "storage"));
		const refused = await checkPodman(hostEnv(), state);

		expect(refused.isErr() && refused.error.message).toContain(`store directory ${join(state, "storage")}`);
	});

	test("recorded in the launcher's database, as a launch before the launcher had its own store left it, makes the launcher refuse", async () => {
		const state = newState();
		const runtimeDir = join(state, "run");

		mkdirSync(runtimeDir, { mode: 0o700 });
		mkdirSync(join(state, "storage"), { mode: 0o700 });
		await scratchPodman(scratch, { graphRoot, runRoot: join(runtimeDir, "containers"), database: join(state, "libpod"), runtimeDir }, "info");
		const refused = await checkPodman(hostEnv(), state);

		expect(refused.isErr() && refused.error.message).toContain(`graphroot ${graphRoot}`);
	});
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
