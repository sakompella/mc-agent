import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { MCSDK_DIR, statePodman } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED container ExecutionEnv: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

async function withEnv(use: (env: ContainerExecutionEnv) => Promise<void>): Promise<void> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "env-test-")));
	const workspace = join(root, "work");
	mkdirSync(workspace);
	const socket = join(root, "broker.sock");
	const broker = createServer((connection) => connection.end());
	await new Promise<void>((resolve) => broker.listen(socket, resolve));
	let env: ContainerExecutionEnv | undefined;

	try {
		env = await ContainerExecutionEnv.start({
			workspace: workspaceUnder(root, workspace).unwrap(),
			docs: hostPath(MCSDK_DIR).unwrap(),
			sdk: hostPath(MCSDK_DIR).unwrap(),
			brokerSocket: brokerSocketAt(socket).unwrap(),
			image: imageRef(IMAGE).unwrap(),
		});
		await use(env);
	} finally {
		await env?.cleanup(BACKGROUND_CONTEXT);
		await new Promise<void>((resolve, reject) => broker.close((error) => (error ? reject(error) : resolve())));
		(await unshare(["rm", "-rf", root])).unwrap();
		rmSync(root, { recursive: true, force: true });
	}
}

registerEnvConformance({ describe: describe.skipIf(!available), expect, it: test }, "container ExecutionEnv", withEnv, { shell: ["bash", "-c"] });

describe.skipIf(!available)("conversation container lifecycle", () => {
	test("commands share a process namespace and tmp until cleanup", async () =>
		withEnv(async (env) => {
			const result = await env.exec("printf retained > /tmp/conversation-file; printf $PPID > parent", undefined, BACKGROUND_CONTEXT);

			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const parent = await env.readTextFile("parent", BACKGROUND_CONTEXT);
			let output = "";
			await env.exec(
				"cat /tmp/conversation-file; printf $PPID",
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
			expect(await env.exec("ln -s /etc/shadow link; cat link", undefined, ctx)).toMatchObject({ ok: true, value: { exitCode: 1 } });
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
