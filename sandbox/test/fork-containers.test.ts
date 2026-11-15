import { Result } from "better-result";
import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { connect } from "../../mcsdk/src/client.ts";
import { containerEnv } from "../src/agent.ts";
import type { ContainerExecutionEnv } from "../src/container-env.ts";
import { checkPodman, imageRef, unshare } from "../src/launcher.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { PROTOCOL_VERSION } from "../src/protocol.ts";
import { rawExecution, readTrace, simRuntime, statePodman, testerSays } from "./support.ts";
import sandboxImage from "../image.json";

const IMAGE = `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

const until = async (predicate: () => boolean): Promise<void> => {
	const deadline = performance.now() + 10000;

	while (!predicate() && performance.now() < deadline) await Bun.sleep(10);
	expect(predicate()).toBe(true);
};

test("fork socket refuses raw control and chat while leaving the main holder untouched", async () => {
	const run = await simRuntime();
	const main = connect(run.runtime.layout.socket);
	const fork = await rawExecution(run.runtime.layout.forkSocket);

	try {
		expect(await main.core.takeControl()).toMatchObject({ status: "ok" });

		for (const kind of ["control.take", "control.release", "say"]) {
			const request: Record<string, string> = kind === "say" ? { id: kind, kind, text: "not sent" } : { id: kind, kind };

			expect(await fork.send(request)).toMatchObject({ ok: false, error: { code: "no-control" } });
		}

		expect(await main.core.control.status()).toEqual(Result.ok({ held: true }));
		expect(run.sim.chat.sent).toEqual([]);
	} finally {
		fork.socket.destroy();
		await run.stop();
	}
});

test.skipIf(!available)(
	"fork containers share work, isolate tmp, refuse raw control and chat, and end on answer, caller exit or stop",
	async () => {
		const run = await simRuntime();
		const faux = fauxProvider({ provider: "fork-container", models: [{ id: "faux", input: ["text"] }] });
		const models = createModels();
		const envs: ContainerExecutionEnv[] = [];
		const fileResults: ToolResultMessage[] = [];
		let result = "";
		let zombieTurns = 0;

		const raw = String.raw`import { createConnection } from "node:net";
const socket = createConnection("/run/broker.sock");
let pending = "";
let index = 0;
const requests = [
{ id: "hello", kind: "hello", protocol: ${PROTOCOL_VERSION}, parent: process.env.MCSDK_PARENT },
{ id: "take", kind: "control.take" },
{ id: "release", kind: "control.release" },
{ id: "say", kind: "say", text: "must not send" }
];
socket.on("connect", () => socket.write(JSON.stringify(requests[index++]) + "\n"));
socket.on("data", chunk => {
pending += chunk.toString();
while (pending.includes("\n")) {
const at = pending.indexOf("\n");
console.log(pending.slice(0, at));
pending = pending.slice(at + 1);
if (index === requests.length) { socket.end(); return; }
socket.write(JSON.stringify(requests[index++]) + "\n");
}
});`;

		models.setProvider(faux.provider);

		const respond: Parameters<typeof faux.setResponses>[0][number] = async (ctx, options) => {
			faux.appendResponses([respond]);
			const last = ctx.messages.at(-1);

			if (last?.role === "user" && JSON.stringify(ctx.messages).includes("zombie-task") && JSON.stringify(last).includes("bash ")) {
				zombieTurns++;
				await Bun.sleep(300);

				return fauxAssistantMessage([fauxToolCall("write", { path: "zombie-escaped", content: "bad" }), fauxToolCall("bash", { command: "say zombie-chat" })], { stopReason: "toolUse" });
			}

			if (last?.role === "toolResult" && JSON.stringify(ctx.messages).includes("cleanup-task")) {
				await new Promise<void>((resolve) => {
					if (options?.signal?.aborted) resolve();
					else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});

				return fauxAssistantMessage(fauxText("cancelled"), { stopReason: "aborted" });
			}

			if (last?.role === "toolResult" && JSON.stringify(ctx.messages).includes("write-task")) {
				fileResults.push(last);

				if (last.toolName === "write") return fauxAssistantMessage([fauxToolCall("read", { path: "fork-written" })], { stopReason: "toolUse" });

				return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "written" })], { stopReason: "toolUse" });
			}

			if (last?.role === "toolResult" && JSON.stringify(ctx.messages).includes("files-task")) {
				fileResults.push(last);

				if (fileResults.length === 1) return fauxAssistantMessage([fauxToolCall("edit", { path: "/tmp/fork-file", oldText: "walnut", newText: "oak" })], { stopReason: "toolUse" });

				if (fileResults.length === 2) return fauxAssistantMessage([fauxToolCall("read", { path: "crop.png" })], { stopReason: "toolUse" });

				if (fileResults.length === 3) return fauxAssistantMessage([fauxToolCall("write", { path: "not-selected", content: "bad" })], { stopReason: "toolUse" });

				return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "files checked" })], { stopReason: "toolUse" });
			}

			if (last?.role === "toolResult") {
				result = JSON.stringify(last);

				return fauxAssistantMessage([fauxToolCall("fork_answer", { answer: "checked" })], { stopReason: "toolUse" });
			}

			if (JSON.stringify(ctx.messages).includes("write-task")) return fauxAssistantMessage([fauxToolCall("write", { path: "fork-written", content: "birch" })], { stopReason: "toolUse" });

			if (JSON.stringify(ctx.messages).includes("files-task")) return fauxAssistantMessage([fauxToolCall("read", { path: "/tmp/fork-file" })], { stopReason: "toolUse" });

			if (JSON.stringify(ctx.messages).includes("zombie-task")) return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 300", async: true })], { stopReason: "toolUse" });

			if (JSON.stringify(ctx.messages).includes("cleanup-task"))
				return fauxAssistantMessage([fauxToolCall("bash", { command: "echo alive > /tmp/child; sleep 300", async: true })], { stopReason: "toolUse" });

			if (JSON.stringify(ctx.messages).includes("raw-fork-task"))
				return fauxAssistantMessage([fauxToolCall("bash", { command: `test ! -e /tmp/main-only && cat shared && bun run raw.ts && echo fork > /tmp/fork-only` })], { stopReason: "toolUse" });

			return fauxAssistantMessage(fauxText("ready"));
		};

		faux.setResponses([respond]);

		const start = async (socket: string) => {
			const env = await containerEnv(run.root, imageRef(IMAGE).unwrap(), socket === run.runtime.layout.socket ? "main" : "fork")(run.runtime.layout);

			if (socket === run.runtime.layout.forkSocket) await env.writeFile("/tmp/fork-file", "walnut", BACKGROUND_CONTEXT);
			envs.push(env);

			return env;
		};

		let stopped = false;
		const mainEnv = await start(run.runtime.layout.socket);
		await mainEnv.exec("echo main > /tmp/main-only; echo shared-workspace > shared", undefined, BACKGROUND_CONTEXT);
		await mainEnv.writeFile("raw.ts", raw, BACKGROUND_CONTEXT);
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3foAAAAASUVORK5CYII=", "base64");

		await mainEnv.writeFile("crop.png", png, BACKGROUND_CONTEXT);

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: run.runtime,
			storage: new MemoryStorage(),
			models,
			model: { provider: "fork-container", modelId: "faux" },
			alias: "main",
			instructions: "Play.",
			disabled: ["edit"],
			startEnv: async () => mainEnv,
			startForkEnv: () => start(run.runtime.layout.forkSocket),
		});

		try {
			await loop.deliver(testerSays("hello"));
			const sdk = connect(run.runtime.layout.socket);

			expect(await sdk.core.takeControl()).toMatchObject({ status: "ok" });
			expect(await sdk.ai.fork({ task: "raw-fork-task", tools: ["bash"] })).toEqual(Result.ok("checked"));
			await until(() => envs.length === 2 && envs[1]?.closed === true);
			expect(result).toContain("no-control");
			expect(result.match(/no-control/g)).toHaveLength(3);
			expect(result).toContain("shared-workspace");
			expect(await mainEnv.exists("/tmp/fork-only", BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: false });
			expect(await sdk.core.control.status()).toEqual(Result.ok({ held: true }));
			expect(run.sim.chat.sent).toEqual([]);

			expect(await sdk.ai.fork({ task: "files-task", tools: ["read", "edit"] })).toEqual(Result.ok("files checked"));
			expect(JSON.stringify(fileResults[0]?.content)).toContain("walnut");
			expect(fileResults[1]?.isError).toBe(true);
			expect(JSON.stringify(fileResults[1]?.content)).toContain("ToolDisabled");
			expect(fileResults[2]?.content).toContainEqual({ type: "image", mimeType: "image/png", data: png.toString("base64") });
			expect(fileResults[3]?.isError).toBe(true);
			expect(JSON.stringify(fileResults[3]?.content)).toContain("ToolDisabled");
			expect(await mainEnv.exists("not-selected", BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: false });
			expect(await mainEnv.exists("/tmp/fork-file", BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: false });

			expect(await sdk.ai.fork({ task: "write-task", tools: ["read", "write"] })).toEqual(Result.ok("written"));
			expect(await mainEnv.readTextFile("fork-written", BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: "birch" });

			expect(await sdk.ai.fork({ task: "zombie-task", tools: ["bash"] })).toEqual(Result.ok("checked"));
			await until(() => envs.at(-1)?.closed === true);
			await Bun.sleep(500);
			expect(zombieTurns).toBe(0);
			expect(await mainEnv.exists("zombie-escaped", BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: false });
			expect(run.sim.chat.sent).toEqual([]);
			expect(await sdk.core.control.status()).toEqual(Result.ok({ held: true }));
			const forkExecutions = readTrace(run.runtime.layout.trace).filter((line) => line.kind === "execution" && line.attrs.socket === "fork");

			expect(forkExecutions.length).toBeGreaterThan(0);

			for (const line of forkExecutions) expect(line.attrs.fork).toEqual(expect.any(String));

			for (const mode of ["caller-ended", "run-stopped"]) {
				const caller = await rawExecution(run.runtime.layout.socket);
				const count = envs.length;
				const pending = caller.send({ id: "fork", kind: "ai.fork", task: "cleanup-task", tools: ["bash"] });

				await until(() => envs.length > count);
				const child = envs.at(-1);

				if (child === undefined) throw new Error("fork did not start");
				let alive = false;

				for (let attempt = 0; attempt < 100 && !alive; attempt++) {
					const file = await child.exists("/tmp/child", BACKGROUND_CONTEXT);

					alive = file.ok && file.value;

					if (!alive) await Bun.sleep(10);
				}

				expect(alive).toBe(true);

				if (mode === "caller-ended") caller.socket.destroy();
				else {
					stopped = true;
					await loop.stop();
					await pending;
					caller.socket.destroy();
				}

				await until(() => child.closed);
				expect(await child.exec("echo escaped", undefined, BACKGROUND_CONTEXT)).toMatchObject({ ok: false });
			}
		} finally {
			if (!stopped) await loop.stop();
			await run.runtime.stop();
			(await unshare(["rm", "-rf", run.root])).unwrap();
			run.remove();
		}
	},
	30000,
);
