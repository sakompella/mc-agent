import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
	BROKER_SOCKET_MOUNT,
	DOCS_MOUNT,
	type HostPath,
	hostPath,
	imageRef,
	launch,
	podmanArgs,
	podmanEnv,
	refusalOfEnv,
	refusalOfPodman,
	ROOTFUL_SOCKET,
	type SandboxSpec,
	WORKSPACE_MOUNT,
	type Workspace,
	workspaceUnder,
} from "../src/launcher.ts";

const path = (raw: string): HostPath => hostPath(raw).unwrap();

// SAFETY: these tests only format a command line from the path, and no container starts, so no directory needs to exist.
const specOf = (workspace: string, docs: string, brokerSocket: string, image: string, command: readonly string[]): SandboxSpec => ({
	workspace: workspace as Workspace,
	docs: path(docs),
	brokerSocket: path(brokerSocket),
	image: imageRef(image).unwrap(),
	command,
});

const CANON = specOf("/h/workspace", "/h/docs", "/h/broker.sock", "example.test/image:1", ["probe", "--flag"]);

const CANON_PROFILE = path("/h/seccomp.json");

const flagsBeforeImage = (spec: SandboxSpec, profile: HostPath): string[] => podmanArgs(spec, profile).slice(0, podmanArgs(spec, profile).length - 1 - spec.command.length);

const drawSegments = (tc: hegel.TestCase): string => tc.draw(gs.arrays(gs.text({ minSize: 1, maxSize: 8 }).filter((s) => !/[,\n\0/]/.test(s) && s !== "." && s !== ".."), { minSize: 1, maxSize: 5 })).join("/");

describe("the podman command line", () => {
	test("is the fixed flags, the generated profile, the workspace read-write, the docs read-only, the broker socket, then the image and the command", () => {
		expect(podmanArgs(CANON, CANON_PROFILE)).toEqual([
			"run",
			"--rm",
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
			"--security-opt",
			"seccomp=/h/seccomp.json",
			"--mount",
			`type=bind,source=/h/workspace,target=${WORKSPACE_MOUNT},rw,chown`,
			"--mount",
			`type=bind,source=/h/docs,target=${DOCS_MOUNT},ro`,
			"--mount",
			`type=bind,source=/h/broker.sock,target=${BROKER_SOCKET_MOUNT}`,
			"example.test/image:1",
			"probe",
			"--flag",
		]);
	});

	test("differs between specs only in the four host paths, the image and the command", () => {
		hegel.test((tc) => {
			const workspace = `/w/${drawSegments(tc)}`;
			const docs = `/d/${drawSegments(tc)}`;
			const socket = `/s/${drawSegments(tc)}`;
			const profile = `/p/${drawSegments(tc)}`;
			const spec = specOf(workspace, docs, socket, "img", tc.draw(gs.arrays(gs.text(), { maxSize: 5 })));

			const masked = flagsBeforeImage(spec, path(profile)).map((arg) =>
				arg.replace(spec.workspace, "/h/workspace").replace(spec.docs, "/h/docs").replace(spec.brokerSocket, "/h/broker.sock").replace(profile, "/h/seccomp.json"),
			);

			expect(masked).toEqual(flagsBeforeImage({ ...CANON, command: spec.command }, CANON_PROFILE));
		});
	});

	test("puts the command after the image, so no command argument is read as a podman option", () => {
		hegel.test((tc) => {
			const command = tc.draw(gs.arrays(gs.sampledFrom(["--privileged", "-v", "--network=host", "--cap-add=ALL", "--pid", "host", "--userns=host", "-it", "--"]), { maxSize: 6 }));
			const args = podmanArgs({ ...CANON, command }, CANON_PROFILE);

			expect(args.slice(args.length - command.length)).toEqual(command);
			expect(args.indexOf(CANON.image)).toBe(args.length - command.length - 1);
		});
	});
});

describe("the environment podman gets", () => {
	test("is HOME, PATH and the XDG directories from the caller, and none of what changes namespaces, config, connection or proxy", () => {
		const caller = {
			HOME: "/home/u",
			PATH: "/bin",
			XDG_RUNTIME_DIR: "/run/u",
			XDG_CONFIG_HOME: "/cfg",
			XDG_DATA_HOME: "/data",
			PODMAN_USERNS: "keep-id",
			CONTAINERS_CONF: "/evil.conf",
			CONTAINERS_CONF_OVERRIDE: "/evil.conf",
			CONTAINER_HOST: "unix:///run/podman/podman.sock",
			HTTP_PROXY: "http://user:secret@x",
			https_proxy: "http://user:secret@x",
			LD_PRELOAD: "/evil.so",
		};

		expect(podmanEnv(caller)).toEqual({ HOME: "/home/u", PATH: "/bin", XDG_RUNTIME_DIR: "/run/u", XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" });
		expect(podmanEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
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

	test("podman is accepted only if it runs containers itself and rootless", () => {
		hegel.test((tc) => {
			const rootless = tc.draw(gs.booleans());
			const serviceIsRemote = tc.draw(gs.booleans());

			expect(refusalOfPodman({ host: { security: { rootless }, serviceIsRemote } }) === null).toBe(rootless && !serviceIsRemote);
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
