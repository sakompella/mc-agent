import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { containerSkip, readTrace, runIn, statePodman } from "./support.ts";
import { pinnedPodman, checkPodman, imageRef, inspectImage } from "../src/launcher.ts";
import { checkoutImageInputs } from "../src/image-inputs.ts";
import { LIBRARY_STORE } from "../src/run-sdk.ts";
import {
	cli,
	CLONE_NAMESPACE_FLAGS,
	DENIED_SYSCALLS,
	ECONNREFUSED,
	ENETUNREACH,
	ENOSYS,
	EROFS,
	HOST_UID,
	hostBackedMounts,
	hostEnv,
	IMAGE,
	mappingRefusals,
	plantPauseProcess,
	type Probed,
	type Run,
	startRun,
	stopRun,
	unshare,
} from "./sandbox-support.ts";

const skip = await containerSkip("sandbox container tests", IMAGE);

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
