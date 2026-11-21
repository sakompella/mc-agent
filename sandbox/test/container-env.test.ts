import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { ExecutionError, FileError } from "@earendil-works/pi-durable/env";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, launch, requireSystemd, unshare, workspaceUnder, type SandboxSpec } from "../src/launcher.ts";
import { MCSDK_DIR, statePodman, testLibraries } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED container ExecutionEnv: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

async function withLaunchSpec(use: (spec: Omit<SandboxSpec, "command" | "interactive">) => Promise<void>): Promise<void> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "env-test-")));
	const workspace = join(root, "work");
	mkdirSync(workspace);
	const socket = join(root, "broker.sock");
	const broker = createServer((connection) => connection.end());
	await new Promise<void>((resolve) => broker.listen(socket, resolve));

	try {
		const spec = {
			workspace: workspaceUnder(root, workspace).unwrap(),
			sdk: hostPath(MCSDK_DIR).unwrap(),
			libraries: hostPath(testLibraries()).unwrap(),
			brokerSocket: brokerSocketAt(socket).unwrap(),
			image: imageRef(IMAGE).unwrap(),
		};

		await use(spec);
	} finally {
		await new Promise<void>((resolve, reject) => broker.close((error) => (error ? reject(error) : resolve())));
		(await unshare(["rm", "-rf", root])).unwrap();
		rmSync(root, { recursive: true, force: true });
	}
}

async function withEnv(use: (env: ContainerExecutionEnv, spec: Omit<SandboxSpec, "command" | "interactive">) => Promise<void>): Promise<void> {
	await withLaunchSpec(async (spec) => {
		const env = await ContainerExecutionEnv.start(spec);

		try {
			await use(env, spec);
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});
}

registerEnvConformance({ describe: describe.skipIf(!available), expect, it: test }, "container ExecutionEnv", withEnv, { shell: ["bash", "-c"] });

describe.skipIf(!available)("conversation container lifecycle", () => {
	test("commands share a process namespace and tmp until cleanup", async () =>
		withEnv(async (env) => {
			const result = await env.exec("printf retained > /tmp/conversation-file; printf ready > parent", undefined, BACKGROUND_CONTEXT);

			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const parent = await env.readTextFile("parent", BACKGROUND_CONTEXT);
			let output = "";
			await env.exec(
				"cat /tmp/conversation-file; cat parent",
				{
					onOutput: (text) => {
						output += text;
					},
				},
				BACKGROUND_CONTEXT,
			);
			expect(parent.ok).toBe(true);

			if (parent.ok) expect(output).toBe(`retained${parent.value}`);
		}));
});

describe.skipIf(!available)("container file operations", () => {
	test("binary files, line readers, append, truncate, metadata and temporary files", async () =>
		withEnv(async (env) => {
			const ctx = BACKGROUND_CONTEXT;
			expect(await env.writeFile("data", Buffer.from([0, 255, 128, 10]), ctx)).toMatchObject({ ok: true });
			const bytes = await env.readBinaryFile("data", ctx);
			expect(bytes.ok).toBe(true);

			if (bytes.ok) expect([...bytes.value]).toEqual([0, 255, 128, 10]);
			const payload = new Uint8Array(1024 * 1024).fill(255);
			await env.writeFile("megabyte", payload, ctx);
			const megabyte = await env.readBinaryFile("megabyte", ctx);
			expect(megabyte.ok).toBe(true);

			if (megabyte.ok) expect(megabyte.value.byteLength).toBe(payload.byteLength);

			await env.writeFile("nested/lines", "one\ntwo\n", ctx);
			await env.appendFile("nested/lines", "three", ctx);
			await env.flushFile("nested/lines", ctx);
			const reader = await env.openTextLineReader("nested/lines", ctx);
			expect(reader.ok).toBe(true);

			if (reader.ok) {
				expect(await reader.value.readLine(ctx)).toMatchObject({
					ok: true,
					value: { text: "one", terminated: true },
				});
				await reader.value.close(ctx);
			}

			expect(await env.readTextLines("nested/lines", { maxLines: 2 }, ctx)).toMatchObject({ ok: true, value: ["one", "two"] });
			await env.truncateFile("nested/lines", 3, ctx);
			expect(await env.readTextFile("nested/lines", ctx)).toMatchObject({
				ok: true,
				value: "one",
			});
			expect(await env.fileInfo("nested/lines", ctx)).toMatchObject({
				ok: true,
				value: { size: 3 },
			});
			expect(await env.listDir("nested", ctx)).toMatchObject({
				ok: true,
				value: [{ name: "lines" }],
			});
			expect(await env.canonicalPath("nested/../data", ctx)).toMatchObject({
				ok: true,
				value: "/work/data",
			});
			expect(await env.joinPath(["a", "b"], ctx)).toMatchObject({
				ok: true,
				value: "a/b",
			});
			expect(await env.createTempDir(undefined, ctx)).toMatchObject({
				ok: true,
			});
			expect(await env.createTempFile({ suffix: ".txt" }, ctx)).toMatchObject({
				ok: true,
			});
			expect(await env.exists("/etc/shadow", ctx)).toMatchObject({
				ok: true,
				value: false,
			});
			expect(await env.exec(`ln -s ${JSON.stringify(join(import.meta.dir, "container-env.test.ts"))} link; cat link`, undefined, ctx)).toMatchObject({
				ok: true,
				value: { exitCode: 1 },
			});
		}));
});

describe.skipIf(!available)("container processes", () => {
	test("cancel kills only its process group while another command finishes and logs stay readable", async () =>
		withEnv(async (env) => {
			const controller = new AbortController();
			const ctx = BACKGROUND_CONTEXT;
			const running = env.exec("mkdir -p .bash; echo started > .bash/1.log; sleep 30 & wait; echo escaped >> .bash/1.log", undefined, withAbortSignal(controller.signal, ctx));

			const other = env.exec(
				"sleep 0.3; printf independent",
				{
					env: { MCSDK_PARENT: "test-span" },
					onOutput: (text) => {
						output += text;
					},
				},
				ctx,
			);

			let output = "";
			let seen = false;

			for (let attempt = 0; attempt < 100; attempt++) {
				const log = await env.readTextFile(".bash/1.log", ctx);

				if (log.ok && log.value.includes("started")) {
					seen = true;
					break;
				}

				await Bun.sleep(10);
			}

			expect(seen).toBe(true);
			controller.abort();
			await env.writeFile("release-sibling", "", ctx);
			expect(await running).toMatchObject({ ok: false, error: { code: "aborted" } });
			expect(await other).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output).toBe("independent");
			expect(await env.readTextFile(".bash/1.log", ctx)).toMatchObject({ ok: true, value: "started\n" });
			let children = "";
			await env.exec(
				"ps -eo comm=,stat= | grep '^sleep ' | grep -v ' Z' || true",
				{
					onOutput: (text) => {
						children += text;
					},
				},
				ctx,
			);
			expect(children).toBe("");
		}));
});

describe.skipIf(!available)("untrusted container output", () => {
	for (const command of [
		"printf 'garbage\n' > /proc/1/fd/1",
		'printf \'{"kind":"result","id":2,"value":{"ok":true,"value":{"exitCode":"wrong"}}}\n\' > /proc/1/fd/1; sleep 30',
		"head -c 9000000 /dev/zero > /proc/1/fd/1",
	]) {
		test(command, async () =>
			withEnv(async (env) => {
				const result = await env.exec(command, undefined, BACKGROUND_CONTEXT);
				expect(result.ok).toBe(false);

				if (!result.ok) expect(result.error).toBeInstanceOf(ExecutionError);
				const closed = await env.readTextFile("missing", BACKGROUND_CONTEXT);
				expect(closed.ok).toBe(false);

				if (!closed.ok) expect(closed.error).toBeInstanceOf(FileError);
			}),
		);
	}

	test("stderr flood is drained without retention", async () =>
		withEnv(async (env) => {
			expect(await env.exec("head -c 50000000 /dev/zero > /proc/1/fd/2", undefined, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		}));
	test("blocked FIFO read cancellation ends the env within its watchdog", async () =>
		withEnv(async (env) => {
			await env.exec("mkfifo blocked", undefined, BACKGROUND_CONTEXT);
			const controller = new AbortController();
			const started = performance.now();
			const running = env.readTextFile("blocked", withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
			setTimeout(() => controller.abort(), 100);
			expect(await running).toMatchObject({ ok: false, error: { code: "aborted" } });
			expect(performance.now() - started).toBeLessThan(3000);
		}));

	test("detached and double-detached descendants die, sibling survives", async () =>
		withEnv(async (env) => {
			const ctx = BACKGROUND_CONTEXT;
			const controller = new AbortController();
			const source = `import { writeFileSync } from "node:fs"; const child = Bun.spawn(["bun", "-e", 'Bun.spawn(["sleep", "30"], {detached:true, stdout:"ignore", stderr:"ignore", stdin:"ignore"}).unref()'], { detached: true, stdout: "ignore", stderr: "ignore", stdin: "ignore" }); await child.exited; writeFileSync("detached-ready", "ready"); await Bun.sleep(30000);`;
			await env.writeFile("detach.ts", source, ctx);
			const running = env.exec("bun detach.ts", undefined, withAbortSignal(controller.signal, ctx));
			const sibling = env.exec("while [ ! -e release-sibling ]; do sleep 0.05; done; echo sibling", undefined, ctx);

			for (let attempt = 0; attempt < 100; attempt++) {
				const ready = await env.exists("detached-ready", ctx);

				if (ready.ok && ready.value) break;
				await Bun.sleep(10);
			}

			controller.abort();
			await env.writeFile("release-sibling", "", ctx);
			expect(await running).toMatchObject({ ok: false, error: { code: "aborted" } });
			expect(await sibling).toMatchObject({ ok: true, value: { exitCode: 0 } });
			await Bun.sleep(100);
			let children = "";
			await env.exec(
				"pgrep -x sleep || true",
				{
					onOutput: (text) => {
						children += text;
					},
				},
				ctx,
			);
			expect(children).toBe("");
		}));
});

describe.skipIf(!available)("environment shutdown", () => {
	test("cleanup and host death remove their containers and all processes", async () =>
		withEnv(async (env, spec) => {
			const ctx = BACKGROUND_CONTEXT;
			let name = "";
			await env.exec(
				"cat /proc/sys/kernel/hostname",
				{
					onOutput: (text) => {
						name += text;
					},
				},
				ctx,
			);
			await env.cleanup(ctx);
			expect((await statePodman(["container", "exists", name.trim()])).code).not.toBe(0);
			const source = `import {ContainerExecutionEnv} from ${JSON.stringify(join(import.meta.dir, "../src/container-env.ts"))}; import {BACKGROUND_CONTEXT} from "@earendil-works/chord/context"; const env = await ContainerExecutionEnv.start(${JSON.stringify(spec)}); await env.exec("cat /proc/sys/kernel/hostname", {onOutput: text => process.stdout.write(text)}, BACKGROUND_CONTEXT); setInterval(()=>{},1000);`;
			const host = Bun.spawn([process.execPath, "-e", source], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
			const reader = host.stdout.getReader();
			const first = await reader.read();
			expect(first.done).toBe(false);
			const containerName = new TextDecoder().decode(first.value).trim();
			host.kill("SIGKILL");
			await host.exited;
			reader.releaseLock();

			for (let attempt = 0; attempt < 100; attempt++) {
				if ((await statePodman(["container", "exists", containerName])).code !== 0) break;
				await Bun.sleep(20);
			}

			expect((await statePodman(["container", "exists", containerName])).code).not.toBe(0);
		}));
});

describe.skipIf(!available)("large transfers and command paths", () => {
	test("oversized reads return typed errors and chunked writes keep the env alive", async () =>
		withEnv(async (env) => {
			const ctx = BACKGROUND_CONTEXT;
			const binary = new Uint8Array(7 * 1024 * 1024).fill(255);
			expect(await env.writeFile("large.bin", binary, ctx)).toMatchObject({ ok: true });
			expect(await env.exec("wc -c < large.bin", undefined, ctx)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const read = await env.readBinaryFile("large.bin", ctx);
			expect(read).toMatchObject({ ok: false, error: { code: "invalid" } });
			const text = "é".repeat(5 * 1024 * 1024);
			expect(await env.writeFile("large.txt", text, ctx)).toMatchObject({ ok: true });
			expect(await env.readTextFile("large.txt", ctx)).toMatchObject({ ok: false, error: { code: "invalid" } });
			expect(await env.readTextLines("large.txt", undefined, ctx)).toMatchObject({ ok: false, error: { code: "invalid" } });
			expect(await env.exists("large.txt", ctx)).toMatchObject({ ok: true, value: true });
			let peak = "";
			await env.exec(
				"cat /sys/fs/cgroup/memory.peak",
				{
					onOutput: (text) => {
						peak += text;
					},
				},
				ctx,
			);
			expect(Number(peak.trim())).toBeLessThan(256 * 1024 * 1024);
			const reader = await env.openBinaryReader("large.txt", undefined, ctx);

			if (!reader.ok) throw reader.error;
			expect(await reader.value.read(512 * 1024 - 2, 4, ctx)).toMatchObject({ ok: true, value: Uint8Array.from([195, 169, 195, 169]) });
			await reader.value.close(ctx);
		}));
	test("relative argv resolves against cwd and normal completion kills background descendants", async () =>
		withEnv(async (env) => {
			const ctx = BACKGROUND_CONTEXT;
			await env.writeFile("sub/run.sh", "#!/bin/bash\nprintf relative", ctx);
			await env.exec("chmod +x sub/run.sh", undefined, ctx);
			let output = "";
			expect(
				await env.exec(
					["./run.sh"],
					{
						cwd: "sub",
						onOutput: (text) => {
							output += text;
						},
					},
					ctx,
				),
			).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output).toBe("relative");
			expect(await env.exec("sleep 30 & echo started", undefined, ctx)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			let children = "";
			await env.exec(
				"pgrep -x sleep || true",
				{
					onOutput: (text) => {
						children += text;
					},
				},
				ctx,
			);
			expect(children).toBe("");
			expect(await env.exec("kill -TERM $PPID; sleep 5; echo never", undefined, ctx)).toMatchObject({ ok: true, value: { exitCode: 143 } });
		}));
});

describe.skipIf(!available)("container resource limits", () => {
	test.each(Array.from({ length: 10 }, (_, batch) => batch + 1))(
		"four concurrent short programs complete without a launch failure, batch %i",
		async () =>
			withLaunchSpec(async (spec) => {
				await Promise.all(
					Array.from({ length: 4 }, async () => {
						const launched = await launch({ ...spec, interactive: false, command: ["bash", "-c", "printf completed"] }, "pipe");

						expect(launched.isOk()).toBe(true);

						if (launched.isErr()) throw launched.error;
						const container = launched.value;

						try {
							const [code, stdout] = await Promise.all([container.proc.exited, new Response(container.proc.stdout).text(), new Response(container.proc.stderr).text()]);

							expect(code).toBe(0);
							expect(stdout).toBe("completed");
						} finally {
							await container.kill();
							await container.infrastructure;
						}
					}),
				);
			}),
		60_000,
	);

	test(
		"a launch under umask 077 still opens the start gate to the container user",
		async () =>
			withLaunchSpec(async (spec) => {
				const previous = process.umask(0o077);

				try {
					const container = (await launch({ ...spec, interactive: false, command: ["bash", "-c", "printf started"] }, "pipe")).unwrap();
					const [code, stdout] = await Promise.all([container.proc.exited, new Response(container.proc.stdout).text(), new Response(container.proc.stderr).text()]);

					expect(code).toBe(0);
					expect(stdout).toBe("started");
					await container.infrastructure;
				} finally {
					process.umask(previous);
				}
			}),
		60_000,
	);

	test("a missing user bus refuses the launcher before container startup", async () => {
		const result = await requireSystemd("podman", { PATH: process.env.PATH ?? "", DBUS_SESSION_BUS_ADDRESS: "unix:path=/does-not-exist/bus" });

		expect(result.isErr()).toBe(true);

		if (result.isErr()) expect(result.error).toMatchObject({ message: "systemd user bus is unavailable" });
	});

	test("plain exit codes and launcher kills have no resource diagnosis", async () =>
		withEnv(async (_env, spec) => {
			for (const code of [137, 153]) {
				const container = (await launch({ ...spec, interactive: false, command: ["bash", "-c", `exit ${code}`] }, "pipe")).unwrap();

				expect(await container.proc.exited).toBe(code);
				expect(await container.infrastructure).toBeNull();
			}

			const container = (await launch({ ...spec, interactive: false, command: ["bash", "-c", "trap '' TERM; sleep 30"] }, "pipe")).unwrap();

			await container.kill();
			expect(await container.proc.exited).toBe(137);
			expect(await container.infrastructure).toBeNull();
		}));

	test("file writes stop at the hard file limit and workspace growth ends the environment", async () =>
		withEnv(async (env) => {
			const file = await env.exec("head -c 70000000 /dev/zero > too-large", undefined, BACKGROUND_CONTEXT);

			expect(file).toMatchObject({ ok: true });

			if (file.ok) expect(file.value.exitCode).not.toBe(0);

			const result = await env.exec("rm too-large; for n in 1 2 3 4 5; do truncate -s 60000000 file$n; done; sleep 10", undefined, BACKGROUND_CONTEXT);

			expect(result.ok).toBe(false);

			if (!result.ok) expect(result.error.message).toContain("workspace");
		}));

	test("cgroups enforce memory and process limits before adversarial workloads", async () =>
		withEnv(async (env) => {
			let output = "";

			const result = await env.exec(
				"cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max /sys/fs/cgroup/pids.max",
				{
					onOutput: (text) => {
						output += text;
					},
				},
				BACKGROUND_CONTEXT,
			);

			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output.trim().split("\n")).toEqual(["536870912", "0", "128"]);
		}));

	test("memory exhaustion ends the environment with a typed infrastructure error", async () =>
		withEnv(async (env) => {
			const result = await env.exec(["bun", "-e", "const held=[]; while(true) held.push(Buffer.alloc(16*1024*1024,1))"], undefined, BACKGROUND_CONTEXT);
			expect(result.ok).toBe(false);

			if (!result.ok) {
				expect(result.error).toBeInstanceOf(ExecutionError);
				expect(result.error.message).toContain("ResourceLimit: memory");
			}
		}));

	test("a fork bomb ends inside the process bound", async () =>
		withEnv(async (env) => {
			const result = await env.exec("bomb() { bomb | bomb & }; bomb; wait", undefined, BACKGROUND_CONTEXT);
			expect(result.ok).toBe(false);

			if (!result.ok) expect(result.error.message).toContain("ResourceLimit: pids");
		}));
});
