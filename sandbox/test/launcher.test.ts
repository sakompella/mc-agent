import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
	BROKER_SOCKET_MOUNT,
	type BrokerSocket,
	brokerSocketAt,
	type ContainerName,
	DOCS_MOUNT,
	type HostPath,
	hostPath,
	imageRef,
	launch,
	newContainerName,
	podmanArgs,
	podmanConfigFiles,
	podmanEnv,
	refusalOfEnv,
	refusalOfMapping,
	refusalOfPodman,
	refusalOfStoreDir,
	ROOTFUL_SOCKET,
	type SandboxSpec,
	LIBRARIES_MOUNT,
	SDK_MOUNT,
	type StateDir,
	stateDirAt,
	WORKSPACE_MOUNT,
	type Workspace,
	workspaceUnder,
} from "../src/launcher.ts";

const path = (raw: string): HostPath => hostPath(raw).unwrap();

// SAFETY: these tests only format a command line from the paths, and no container starts, so no directory or socket needs to exist.
const specOf = (workspace: string, docs: string, sdk: string, libraries: string, brokerSocket: string, image: string, command: readonly string[]): SandboxSpec => ({
	workspace: workspace as Workspace,
	docs: path(docs),
	sdk: path(sdk),
	libraries: path(libraries),
	brokerSocket: brokerSocket as BrokerSocket,
	interactive: true,
	image: imageRef(image).unwrap(),
	command,
});

const CANON = specOf("/h/workspace", "/h/docs", "/h/sdk", "/h/libraries", "/h/broker.sock", "example.test/image:1", ["probe", "--flag"]);

const CANON_CONFIG = path("/h/podman");

// SAFETY: only formatted into the command line.
const CANON_NAME = "lamo-sandbox-0123456789abcdef" as ContainerName;

const flagsBeforeImage = (spec: SandboxSpec, configDir: HostPath, name: ContainerName): string[] => podmanArgs(spec, configDir, name).slice(0, podmanArgs(spec, configDir, name).length - 1 - spec.command.length);

const drawSegments = (tc: hegel.TestCase): string => tc.draw(gs.arrays(gs.text({ minSize: 1, maxSize: 8 }).filter((s) => !/[,\n\0/]/.test(s) && s !== "." && s !== ".."), { minSize: 1, maxSize: 5 })).join("/");

describe("the podman command line", () => {
	test("is the launcher's mounts.conf, the fixed flags, the container's name, the generated profile, the workspace read-write, the docs and the SDK read-only, the broker socket, stdin kept open, then the image and the command", () => {
		const args = podmanArgs(CANON, CANON_CONFIG, CANON_NAME);

		expect(args).toEqual([
			"--default-mounts-file",
			"/h/podman/mounts.conf",
			"--log-level=warn",
			"--cgroup-manager=systemd",
			"run",
			"--rm",
			"--memory", "536870912",
			"--memory-swap", "536870912",
			"--pids-limit", "128",
			"--ulimit", "fsize=67108864:67108864",
			"--network",
			"none",
			"--cap-drop",
			"all",
			"--security-opt",
			"no-new-privileges",
			"--read-only",
			"--user",
			"1000:1000",
			"--userns",
			"host",
			"--pid",
			"private",
			"--ipc",
			"private",
			"--uts",
			"private",
			"--cgroupns",
			"private",
			"--http-proxy=false",
			"--pull=never",
			"--no-hosts",
			"--passwd=false",
			"--no-healthcheck",
			"--systemd=false",
			"--log-driver=none",
			"--name",
			CANON_NAME,
			"--security-opt",
			"seccomp=/h/podman/seccomp.json",
			"--mount",
			`type=bind,source=/h/workspace,target=${WORKSPACE_MOUNT},rw,chown`,
			"--mount",
			`type=bind,source=/h/docs,target=${DOCS_MOUNT},ro`,
			"--mount",
			`type=bind,source=/h/libraries,target=${LIBRARIES_MOUNT},ro`,
			"--mount",
			`type=bind,source=/h/sdk,target=${SDK_MOUNT},ro`,
			"--mount",
			`type=bind,source=/h/broker.sock,target=${BROKER_SOCKET_MOUNT}`,
			"--interactive",
			"example.test/image:1",
			"probe",
			"--flag",
		]);
		expect(podmanArgs({ ...CANON, interactive: false }, CANON_CONFIG, CANON_NAME)).toEqual(args.filter((arg) => arg !== "--interactive"));
	});

	test("differs between specs only in the six host paths, the config directory, the container's name, whether stdin stays open, the image and the command", () => {
		hegel.test((tc) => {
			const workspace = `/w/${drawSegments(tc)}`;
			const docs = `/d/${drawSegments(tc)}`;
			const sdk = `/k/${drawSegments(tc)}`;
			const libraries = `/l/${drawSegments(tc)}`;
			const socket = `/s/${drawSegments(tc)}`;
			const configDir = `/p/${drawSegments(tc)}`;
			const spec = { ...specOf(workspace, docs, sdk, libraries, socket, "img", tc.draw(gs.arrays(gs.text(), { maxSize: 5 }))), interactive: tc.draw(gs.booleans()) };
			const name = newContainerName();

			const replacements = new Map([
				[spec.workspace, "/h/workspace"],
				[spec.docs, "/h/docs"],
				[spec.sdk, "/h/sdk"],
				[spec.libraries, "/h/libraries"],
				[spec.brokerSocket, "/h/broker.sock"],
				[configDir, "/h/podman"],
				[name, CANON_NAME],
			]);

			const pattern = new RegExp([...replacements.keys()].sort((a, b) => b.length - a.length).map(RegExp.escape).join("|"), "g");
			const masked = flagsBeforeImage(spec, path(configDir), name).map((arg) => arg.replace(pattern, (match) => replacements.get(match) ?? match));

			expect(masked).toEqual(flagsBeforeImage({ ...CANON, interactive: spec.interactive, command: spec.command }, CANON_CONFIG, CANON_NAME));
		});
	});

	test("puts the command after the image, so no command argument is read as a podman option", () => {
		hegel.test((tc) => {
			const command = tc.draw(gs.arrays(gs.sampledFrom(["--privileged", "-v", "--network=host", "--cap-add=ALL", "--pid", "host", "--userns=host", "-it", "--"]), { maxSize: 6 }));
			const args = podmanArgs({ ...CANON, command }, CANON_CONFIG, CANON_NAME);

			expect(args.slice(args.length - command.length)).toEqual(command);
			expect(args.indexOf(CANON.image)).toBe(args.length - command.length - 1);
		});
	});
});

describe("podman's configuration", () => {
	// SAFETY: only formatted into the environment and config files; nothing is made there.
	const STATE = "/h/state" as StateDir;

	test("podman's environment is the caller's PATH, a runtime directory in the launcher's state, and the launcher's directory for everything it reads as configuration", () => {
		expect<Record<string, string>>(podmanEnv("/bin", CANON_CONFIG, STATE)).toEqual({
			PATH: "/bin",
			XDG_RUNTIME_DIR: "/h/state/run",
			DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid?.()}/bus`,
			HOME: "/h/podman",
			XDG_CONFIG_HOME: "/h/podman",
			CONTAINERS_CONF: "/h/podman/containers.conf",
			CONTAINERS_STORAGE_CONF: "/h/podman/storage.conf",
			CONTAINERS_REGISTRIES_CONF: "/h/podman/registries.conf",
		});
	});

	test("the config files hold the launcher's state, its store included, and the hooks directory as written, whatever characters the paths have", () => {
		hegel.test((tc) => {
			// SAFETY: only formatted into the files.
			const state = `/${tc.draw(gs.text({ minSize: 1 }))}` as StateDir;
			const configDir = path(`/p/${drawSegments(tc)}`);
			const files = podmanConfigFiles(configDir, state);

			expect(Bun.TOML.parse(files["storage.conf"])).toEqual({ storage: { driver: "overlay", graphroot: join(state, "storage"), runroot: join(state, "run", "containers") } });
			expect(Bun.TOML.parse(files["containers.conf"])).toEqual({ engine: { hooks_dir: [join(configDir, "hooks.d")], static_dir: join(state, "libpod"), volume_path: join(state, "volumes") } });
			expect([files["registries.conf"], files["mounts.conf"]]).toEqual(["", ""]);
		});
	});
});

describe("host paths and image references", () => {
	test("a host path is absolute, normalised and free of what --mount splits on, or it is refused", () => {
		hegel.test((tc) => {
			const raw = tc.draw(gs.oneOf(gs.text(), gs.text().map((s) => `/${s}/./${s}//..`)));
			const parsed = hostPath(raw);

			if (parsed.isOk()) {
				expect(isAbsolute(parsed.value)).toBe(true);
				expect(resolve(parsed.value)).toBe(parsed.value);
				expect(/[,\n\0]/.test(parsed.value)).toBe(false);
			} else {
				expect(isAbsolute(raw) && !/[,\n\0]/.test(raw)).toBe(false);
			}
		});
	});

	test("an image reference never starts with a dash and holds no whitespace", () => {
		hegel.test((tc) => {
			const parsed = imageRef(tc.draw(gs.text()));

			if (parsed.isOk()) expect(/^[^\s-]\S*$/.test(parsed.value)).toBe(true);
		});
	});
});

describe("refusing the rootful podman", () => {
	test("CONTAINER_HOST is refused in any spelling of the rootful socket's path", () => {
		hegel.test((tc) => {
			const scheme = tc.draw(gs.sampledFrom(["unix://", "unix:", ""]));
			const root = tc.draw(gs.sampledFrom(["/run", "/var/run", "/./run", "/var/./run", "/x/../run"]));
			const detour = tc.draw(gs.sampledFrom(["", "x/../", "./", "/"]));
			const host = `${scheme}${root}/podman/${detour}podman.sock`;

			expect(refusalOfEnv({ CONTAINER_HOST: host })?.message).toContain(ROOTFUL_SOCKET);
		});
	});

	test("another CONTAINER_HOST, or none, is left to the podman check", () => {
		for (const host of [undefined, "unix:///run/user/1000/podman/podman.sock", "unix:///run/podman/podman.sock.d/x", "ssh://core@host/run/podman/podman.sock", "tcp://127.0.0.1:2375"]) {
			expect(refusalOfEnv({ CONTAINER_HOST: host })).toBeNull();
		}
	});

	test("podman is accepted only if it runs containers itself, rootless, with the launcher's storage.conf, graphroot and runroot", () => {
		const LAUNCHERS = { configFile: "/h/podman/storage.conf", graphRoot: "/h/state/storage", runRoot: "/h/state/run/containers" };

		hegel.test((tc) => {
			const rootless = tc.draw(gs.booleans());
			const serviceIsRemote = tc.draw(gs.booleans());
			const configFile = tc.draw(gs.sampledFrom([LAUNCHERS.configFile, "/home/u/.config/containers/storage.conf", "/etc/containers/storage.conf"]));
			const graphRoot = tc.draw(gs.sampledFrom([LAUNCHERS.graphRoot, "/home/u/.local/share/containers/storage"]));
			const runRoot = tc.draw(gs.sampledFrom([LAUNCHERS.runRoot, "/run/user/1000/containers"]));
			const info = { host: { security: { rootless }, serviceIsRemote }, store: { configFile, graphRoot, runRoot } };

			expect(refusalOfPodman(info, LAUNCHERS) === null).toBe(rootless && !serviceIsRemote && configFile === LAUNCHERS.configFile && graphRoot === LAUNCHERS.graphRoot && runRoot === LAUNCHERS.runRoot);
		});
	});

	test("the launcher refuses a rootful CONTAINER_HOST before it looks for podman", async () => {
		const refused = await launch(CANON, "pipe", { PATH: "", CONTAINER_HOST: `unix://${ROOTFUL_SOCKET}` });
		const missing = await launch(CANON, "pipe", { PATH: "" });

		expect(refused.isErr() && refused.error.message).toContain(ROOTFUL_SOCKET);
		expect(missing.isErr() && missing.error.message).not.toContain(ROOTFUL_SOCKET);
	});
});

describe("the workspace root", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "launcher-root-")));
	const root = join(scratch, "runs");
	const inside = join(root, "run-1", "workspace");
	const outside = join(scratch, "elsewhere");

	for (const dir of [inside, join(outside, "sub")]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(root, "file"), "");
	symlinkSync(outside, join(root, "link-to-outside"));
	symlinkSync(root, join(scratch, "link-to-root"));

	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test("a directory below the root is the workspace", () => {
		expect<string>(workspaceUnder(root, inside).unwrap()).toBe(inside);
		expect<string>(workspaceUnder(`${root}/run-1/..`, `${root}/run-1/workspace/`).unwrap()).toBe(inside);
	});

	test("the root itself, its parent, a sibling directory, a path that only starts like the root, and a file are refused", () => {
		for (const raw of [root, scratch, outside, `${root}-other`, join(root, "file"), join(root, "missing"), "/"]) {
			expect(workspaceUnder(root, raw).isErr()).toBe(true);
		}
	});

	test("a symlink in the way is refused, whether it is the workspace, a parent of it or the root", () => {
		expect(workspaceUnder(root, join(root, "link-to-outside")).isErr()).toBe(true);
		expect(workspaceUnder(root, join(root, "link-to-outside", "sub")).isErr()).toBe(true);
		expect(workspaceUnder(join(scratch, "link-to-root"), join(scratch, "link-to-root", "run-1", "workspace")).isErr()).toBe(true);
		expect(workspaceUnder(root, join(scratch, "link-to-root", "run-1", "workspace")).isErr()).toBe(true);
	});

	test("a relative root or workspace is refused", () => {
		expect(workspaceUnder("runs", inside).isErr()).toBe(true);
		expect(workspaceUnder(root, "run-1/workspace").isErr()).toBe(true);
	});
});

describe("the launcher's state directory", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "launcher-state-")));

	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test("is made with its runtime directory, both closed to everyone else", () => {
		const state = stateDirAt(join(scratch, "new", "state")).unwrap();

		expect([statSync(state).mode & 0o777, statSync(join(state, "run")).mode & 0o777]).toEqual([0o700, 0o700]);
	});

	test("is refused when it is open to others or a symlink", () => {
		const open = join(scratch, "open");
		const link = join(scratch, "link");

		mkdirSync(open);
		chmodSync(open, 0o755);
		symlinkSync(stateDirAt(join(scratch, "real")).unwrap(), link);

		expect(stateDirAt(open).isErr()).toBe(true);
		expect(stateDirAt(link).isErr()).toBe(true);
	});
});

describe("a directory of podman's store", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "launcher-store-")));

	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test("is accepted when it is this user's and only the user can write it, and refused when group or others can write it or it is a symlink", () => {
		const dirAt = (name: string, mode: number): string => {
			const dir = join(scratch, name);

			mkdirSync(dir);
			chmodSync(dir, mode);

			return dir;
		};

		for (const mode of [0o700, 0o750, 0o755]) expect(refusalOfStoreDir(dirAt(`mode-${mode.toString(8)}`, mode))).toBeNull();

		for (const mode of [0o770, 0o707, 0o777]) expect(refusalOfStoreDir(dirAt(`mode-${mode.toString(8)}`, mode))).not.toBeNull();
		symlinkSync(join(scratch, "mode-700"), join(scratch, "link"));
		expect(refusalOfStoreDir(join(scratch, "link"))).not.toBeNull();
	});
});

describe("the user namespace podman runs the container in", () => {
	const USER = { name: "u", uid: 1000, gid: 100 };
	const SUBORDINATE = "other:200000:65536\nu:100000:65536\n";
	const PODMAN_MADE = "         0       1000          1\n         1     100000      65536\n";

	test("names the host user from the password database even with no USER in the environment", () => {
		const probe = Bun.spawnSync([process.execPath, "-e", `import { hostUser } from ${JSON.stringify(resolve(import.meta.dir, "../src/launcher.ts"))}; console.log(JSON.stringify(hostUser().unwrap()))`], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } });
		const expected = Bun.spawnSync(["id", "-un"]).stdout.toString().trim();

		expect(JSON.parse(probe.stdout.toString())).toMatchObject({ name: expected });
	});

	test("is accepted when container id 1000 maps into the user's subordinate range, named by user name or uid", () => {
		expect(refusalOfMapping("uid", PODMAN_MADE, SUBORDINATE, USER)).toBeNull();
		expect(refusalOfMapping("gid", PODMAN_MADE, "1000:100000:65536\n", USER)).toBeNull();
	});

	test("is refused when container id 1000 is the host user's own uid or gid, even inside a subordinate range", () => {
		const planted = "0 100000 1000\n1000 1000 1\n1001 101000 60000\n";

		expect(refusalOfMapping("uid", planted, SUBORDINATE, USER)?.message).toContain("maps to host uid 1000");
		expect(refusalOfMapping("gid", "0 100000 1000\n1000 100 1\n", `${SUBORDINATE}u:0:200000\n`, USER)?.message).toContain("maps to host gid 100");
	});

	test("is refused when container id 1000 is unmapped, or maps outside the user's own ranges", () => {
		for (const map of ["0 1000 1\n", "0 1000 1\n1 200000 65536\n", "0 1000 1\n1 165000 65536\n"]) {
			expect(refusalOfMapping("uid", map, SUBORDINATE, USER)).not.toBeNull();
		}
	});
});

describe("the broker socket", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "launcher-socket-")));
	const socketPath = join(scratch, "broker.sock");
	const listener = Bun.listen({ unix: socketPath, socket: { data: () => undefined } });

	afterAll(() => {
		listener.stop(true);
		rmSync(scratch, { recursive: true, force: true });
	});

	test("is a unix socket at the path itself", () => {
		mkdirSync(join(scratch, "dir"));
		writeFileSync(join(scratch, "file"), "");
		symlinkSync(socketPath, join(scratch, "link"));

		expect<string>(brokerSocketAt(socketPath).unwrap()).toBe(socketPath);

		for (const name of ["dir", "file", "link", "missing"]) expect(brokerSocketAt(join(scratch, name)).isErr()).toBe(true);
	});
});
