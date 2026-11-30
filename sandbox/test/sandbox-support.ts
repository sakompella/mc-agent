import { chmodSync, copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { runIn, SANDBOX_DIR, type SimRun, simRun, statePodman } from "./support.ts";
import { unshare as launcherUnshare, WORKSPACE_MOUNT } from "../src/launcher.ts";
import { refusalOfMapping } from "../src/podman-host.ts";
import { LIBRARY_STORE, libraryBundle } from "../src/run-sdk.ts";

export const IMAGE = process.env.LAMO_SANDBOX_TEST_IMAGE ?? "localhost/lamo-sandbox-probe:latest";

export type Mount = { root: string; mountpoint: string; options: string[]; fstype: string };

export type Probed = {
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

export const HOST_UID = process.getuid?.() ?? -1;

export const HOST_USER = { name: userInfo().username, uid: HOST_UID, gid: userInfo().gid };

/** What the launcher checks before it starts a container, checked again from inside: container uid and gid 1000 are subordinate ids of the host user, not its own. */
export const mappingRefusals = (probed: Probed) => [
	refusalOfMapping("uid", probed.uid_map, readFileSync("/etc/subuid", "utf8"), HOST_USER),
	refusalOfMapping("gid", probed.gid_map, readFileSync("/etc/subgid", "utf8"), HOST_USER),
];

export const ENOSYS = 38;

export const EROFS = 30;

export const ECONNREFUSED = 111;

export const CLONE_NAMESPACE_FLAGS = ["CLONE_NEWNS", "CLONE_NEWCGROUP", "CLONE_NEWUTS", "CLONE_NEWIPC", "CLONE_NEWUSER", "CLONE_NEWPID", "CLONE_NEWNET"];

/** The calls of the profile's denied list that exist on 64-bit Linux; the probe calls each by number. */
export const DENIED_SYSCALLS = ["unshare", "setns", "mount", "umount2", "pivot_root", "fsopen", "fsconfig", "fsmount", "fspick", "move_mount", "open_tree", "mount_setattr"];

export const ENETUNREACH = 101;

export const hostEnv = (): NodeJS.ProcessEnv => process.env;

/** `statePodman`, failing unless podman exits 0. */
export const statePodmanOk = async (args: string[], state?: string): Promise<void> => {
	const ran = await statePodman(args, state);

	if (ran.code !== 0) throw new Error(`podman ${args.join(" ")} exited ${ran.code}: ${ran.stderr}`);
};

export const cli = (...args: string[]): string[] => [process.execPath, "src/cli.ts", ...args];

/** The first subordinate range /etc/subuid or /etc/subgid gives the host user. */
export const subordinateRange = (file: string) => {
	const [, first, count] =
		readFileSync(file, "utf8")
			.split("\n")
			.map((line) => line.split(":"))
			.find(([owner]) => owner === userInfo().username || owner === String(HOST_UID)) ?? [];

	return { first: Number(first), count: Number(count) };
};

export type HostIds = { readonly uid: boolean; readonly gid: boolean };

/**
 * A process in a new user and mount namespace whose uid and gid 1000 are, where `onHost` says so, the host user's own uid and group, as a planted pause process would have.
 * Where it does not, the map is the one podman makes: 0 is the host user and every other id subordinate.
 * shadow's newuidmap lets a user map their own ids. The caller kills it.
 */
export const hostMappedNamespace = async (onHost: HostIds): Promise<Bun.Subprocess> => {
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
export const plantPauseProcess = async (runtimeDir: string, onHost: HostIds = { uid: true, gid: true }): Promise<Bun.Subprocess> => {
	const holder = await hostMappedNamespace(onHost);

	mkdirSync(join(runtimeDir, "libpod", "tmp"), { recursive: true, mode: 0o700 });
	writeFileSync(join(runtimeDir, "libpod", "tmp", "pause.pid"), String(holder.pid));

	return holder;
};

/** The workspace belongs to the container user's subordinate uid, so the host user reads and removes it through `podman unshare`. */
export const unshare = async (...command: string[]): Promise<string> => (await launcherUnshare(command)).unwrap();

export const INFRASTRUCTURE_FILES = ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf", "/etc/passwd", "/etc/group", "/run/.containerenv"];

export const DEVICE_NODES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty", "/dev/random", "/dev/urandom"];

export const CONTAINER_ONLY_FILESYSTEMS = ["overlay", "proc", "sysfs", "tmpfs", "devpts", "mqueue", "cgroup", "cgroup2"];

/** Mounts podman and crun make themselves: its generated /etc files, masked /proc and /sys paths, and the standard device nodes. */
export const isPodmanInfrastructure = (mount: Mount): boolean =>
	mount.fstype === "devtmpfs"
		? mount.root === "/null" || DEVICE_NODES.includes(mount.mountpoint)
		: (INFRASTRUCTURE_FILES.includes(mount.mountpoint) && /\/overlay-containers\/[0-9a-f]{64}\/userdata\//.test(mount.root)) ||
			(/^\/(proc|sys)\//.test(mount.mountpoint) && mount.root.endsWith("/crun/.empty-directory"));

/**
 * A filesystem the container made for itself is mounted whole, so its root is "/". A bind of a directory of a host tmpfs (a test run's TMPDIR on a host whose /tmp is tmpfs) also reports `tmpfs`, but its root is the directory's path in that tmpfs,
 * so it is host-backed and the allowlist must name it.
 */
export const isContainerOnly = (mount: Mount): boolean => CONTAINER_ONLY_FILESYSTEMS.includes(mount.fstype) && (mount.fstype !== "tmpfs" || mount.root === "/");

export const hostBackedMounts = (probed: Probed): Mount[] => probed.mounts.filter((mount) => !isContainerOnly(mount) && !isPodmanInfrastructure(mount));

export type Run = { dir: string; workspace: string; sdk: string; libraries: string; socketPath: string; tracePath: string; broker: SimRun; probed: Probed; startedAt: number };

export const stopRun = async (run: Pick<Run, "broker" | "dir">): Promise<void> => {
	await unshare("rm", "-rf", run.dir);
	await run.broker.stop();
};

/** A directory the container user, a subordinate uid, can read: mode 0755, its files 0644. */
export const readableDir = (dir: string, files: Record<string, string>): void => {
	mkdirSync(dir);
	chmodSync(dir, 0o755);

	for (const [name, text] of Object.entries(files)) {
		writeFileSync(join(dir, name), text);
		chmodSync(join(dir, name), 0o644);
	}
};

/** One run: a broker on the game simulator, then a container through the launcher, started with `env` as the launcher's environment, and what the probe in it reported. `interpreter` names the probe's python inside the workspace, as a symlink, when the command's name matters. */
export const startRun = async (hostPort: number, env: NodeJS.ProcessEnv, { image = IMAGE, interpreter }: { image?: string; interpreter?: string } = {}): Promise<Run> => {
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
