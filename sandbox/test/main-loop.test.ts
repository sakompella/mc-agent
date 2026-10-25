import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type MainLoop, openMainLoop, TOOL_NAMES, type ToolName } from "../src/main-loop.ts";
import type { TraceLine } from "../src/trace.ts";
import { World } from "./sim/world.ts";
import { hostEnv, readTrace, SIM_SET, type SimRuntime, simRuntime } from "./support.ts";

type Call = ReturnType<typeof fauxToolCall>;

type ToolUse = { recipient_name: string; parameters: Record<string, string> };

const MODEL = { provider: "faux-main", modelId: "faux" } as const;

const textOf = (message: Message): string =>
	message.role === "assistant" ? "" : !Array.isArray(message.content) ? message.content : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

/**
 * The main loop's model, scripted: each user message it is sent goes to `answer`, which returns the tool calls it makes; after their results it answers "ok" and ends its turn.
 * It keeps what it heard, the tool results it got with their images, and the tools each request listed.
 */
const scriptedModel = (answer: (heard: string) => Call[]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
	const heard: string[] = [];
	const results: { tool: string; text: string; images: { mimeType: string; data: string }[]; isError: boolean }[] = [];
	const listed = new Set<string>();
	let answers = 0;

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);

		for (const message of context.messages) if (message.role === "system") for (const tool of message.toolsAdded ?? []) listed.add(tool.name);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult") {
			for (const message of context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1)) if (message.role === "toolResult") results.push({ tool: message.toolName, text: textOf(message), images: message.content.flatMap((block) => (block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : [])), isError: message.isError });
			answers += 1;

			return fauxAssistantMessage(fauxText("ok"));
		}

		const said = last === undefined ? "" : textOf(last);
		const calls = answer(said);

		heard.push(said);

		if (calls.length > 0) return fauxAssistantMessage(calls, { stopReason: "toolUse" });
		answers += 1;

		return fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, heard, results, listed, answers: () => answers };
};

const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

const WALK = `import { mcsdk } from "mcsdk";

await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1500 });
console.log("walked");
`;

const open = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, disabled: readonly ToolName[] = []): Promise<MainLoop> =>
	openMainLoop({ runtime: t.runtime, storage: new MemoryStorage(), models: model.models, model: MODEL, alias: "main", instructions: "You play.", startEnv: () => hostEnv(t.runtime.layout.workspace), disabled });

const ABOUT = { harness: "programming-agent", objective: "walk", set: SIM_SET, mainModel: "main", timeCapS: 60 } as const;

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("its tools run code; a chat message arrives while a job runs, and the job's end arrives as an event; the trace, the manifest and the records follow", async () => {
		const t = await simRuntime({ about: ABOUT });
		let job = "";
		let stateAtChat: string | null = null;

		const model = scriptedModel((heard) => {
			if (heard.startsWith("User message: walk")) return [fauxToolCall("repl_eval", { code: `await Bun.write("walk.ts", ${JSON.stringify(WALK)}); "written"` }), fauxToolCall("program_run", { program: "walk.ts" })];

			if (heard.startsWith("Chat from aditya")) {
				stateAtChat = t.runtime.program.status(job)?.record.state ?? null;

				return [fauxToolCall("say", { text: "hello aditya" })];
			}

			if (heard.startsWith(`Job ${job}`)) return [fauxToolCall("papercut", { summary: "walk has no way to say how far", expected: "a distance", happened: "only Applied" })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver({ kind: "user", text: "walk" });
		await until(() => model.results.some((result) => result.tool === "program_run"));
		job = JSON.parse(model.results.find((result) => result.tool === "program_run")?.text ?? "{}").job;
		await until(() => t.sim.heldKeys.includes("forward"));
		t.sim.chat.arrive("aditya", "hello there");
		await until(() => model.heard.some((heard) => heard.startsWith(`Job ${job}`)) && model.results.some((result) => result.tool === "papercut"));
		await loop.stop();
		await t.runtime.stop({ ended: "stopped" });

		expect(model.heard).toEqual(["User message: walk", "Chat from aditya: hello there", `Job ${job} (walk.ts) ended: finished. the process exited with code 0`]);
		expect(stateAtChat === "running").toBe(true);
		expect(model.results.find((result) => result.tool === "repl_eval")).toMatchObject({ isError: false, text: expect.stringContaining('"result": "written"') });
		expect(t.sim.chat.sent.map((sent) => sent.text)).toEqual(["hello aditya"]);

		const trace = readTrace(t.runtime.layout.trace);
		const calls = trace.filter((line) => line.kind === "tool-call");
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const call = (name: string): TraceLine | undefined => calls.find((line) => line.name === name);

		expect(calls.map((line) => line.name)).toEqual(["repl_eval", "program_run", "say", "papercut"]);
		expect(calls.every((line) => line.parent !== null && turns.has(line.parent))).toBe(true);
		const record = t.runtime.program.status(job)?.record;

		expect(record?.executions).toHaveLength(1);
		expect(trace.find((line) => line.kind === "execution" && line.execution === record?.executions[0])).toMatchObject({ parent: call("program_run")?.span, attrs: { source: record?.sourceHash } });
		expect(trace.find((line) => line.kind === "game-action" && line.name === "say")).toMatchObject({ parent: call("say")?.span, status: "ok" });
		expect(trace.find((line) => line.kind === "papercut")).toMatchObject({ parent: call("papercut")?.span, attrs: { summary: "walk has no way to say how far", sdk: "0.1.0" } });
		expect(new Set(trace.map((line) => line.span)).size).toBe(trace.length);

		const { layout } = t.runtime;
		const [papercut, ...more] = readFileSync(layout.papercuts, "utf8").trim().split("\n").map((line) => JSON.parse(line));

		expect(more).toEqual([]);
		expect(papercut).toEqual({ run: "run-1", execution: null, span: trace.find((line) => line.kind === "papercut")?.span, parent: call("papercut")?.span, program: null, sdk: "0.1.0", at: expect.any(String), summary: "walk has no way to say how far", expected: "a distance", happened: "only Applied", reproduce: null });

		const manifest = JSON.parse(readFileSync(layout.manifest, "utf8"));

		expect(manifest).toMatchObject({ run: "run-1", status: "finished", harness: "programming-agent", mainModel: "main", objective: "walk", outcome: { ended: "stopped" }, models: {}, limits: { spendUsd: 5, modelCallsInFlight: 4, modelCallsInFlightPerExecution: 2, logRecords: 10_000, logBytes: 50_000_000, timeCapS: 60 }, switches: { heightGrid: false, crosshair: false, entities: false } });
		expect(Date.parse(manifest.endedAt)).toBeGreaterThanOrEqual(Date.parse(manifest.startedAt));
		expect(readFileSync(join(layout.savedWorkspace, "walk.ts"), "utf8")).toBe(WALK);
		expect(readFileSync(layout.conversation, "utf8")).toContain(`[call program_run] {"program":"walk.ts"}`);
		expect(readdirSync(join(layout.docs, "api"))).toContain("index.d.ts");
		t.remove();
	}, 60_000);

	test("view_image puts a workspace image or a recent frame into the conversation as an image; a missing file, a symlink or a call naming both is an error result", async () => {
		const t = await simRuntime({ about: ABOUT });
		const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("a crop")]);
		let frame = "";

		writeFileSync(join(t.runtime.layout.workspace, "crop.png"), png);
		symlinkSync(join(t.runtime.layout.workspace, "crop.png"), join(t.runtime.layout.workspace, "link.png"));

		const model = scriptedModel((heard) => {
			if (heard === "User message: look") return [fauxToolCall("repl_eval", { code: `const { mcsdk } = await import("mcsdk"); const seen = await mcsdk.core.observe(); seen.ok ? seen.value.frame : null` }), fauxToolCall("view_image", { path: "/work/crop.png" }), fauxToolCall("view_image", { path: "gone.png" }), fauxToolCall("view_image", { path: "link.png" }), fauxToolCall("view_image", { path: "crop.png", frame: "1:1" })];

			if (heard === "User message: the frame") return [fauxToolCall("view_image", { frame })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver({ kind: "user", text: "look" });
		await until(() => model.results.filter((result) => result.tool === "view_image").length === 4);
		frame = JSON.parse(model.results.find((result) => result.tool === "repl_eval")?.text ?? "{}").result;
		await loop.deliver({ kind: "user", text: "the frame" });
		await until(() => model.results.filter((result) => result.tool === "view_image").length === 5);
		await loop.stop();

		const viewed = model.results.filter((result) => result.tool === "view_image");

		expect(viewed.map(({ isError, images }) => ({ isError, images: images.length }))).toEqual([
			{ isError: false, images: 1 },
			{ isError: true, images: 0 },
			{ isError: true, images: 0 },
			{ isError: true, images: 0 },
			{ isError: false, images: 1 },
		]);
		expect(viewed[0]?.images).toEqual([{ mimeType: "image/png", data: png.toString("base64") }]);
		expect(viewed.slice(1, 4).map((result) => result.text.split(":")[0])).toEqual(["BadImage (missing)", "BadImage (symlink)", "BadArgument"]);
		expect(viewed[4]?.images[0]?.mimeType).toBe("image/png");
		const traced = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "tool-call" && line.name === "view_image");

		expect(traced.map((line) => line.status)).toEqual(["ok", "error", "error", "error", "ok"]);
		expect(readFileSync(join(t.runtime.layout.blobs, String(traced[0]?.attrs.blob)), "utf8")).toBe(png.toString("base64"));
		await t.stop();
	}, 60_000);

	test("a death arrives as an event naming the kept frame, after the respawn press, and view_image shows that frame", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);

		const model = scriptedModel((heard) => {
			const frame = /frame (\S+);/.exec(heard)?.[1];

			return frame === undefined ? [] : [fauxToolCall("view_image", { frame })];
		});

		const loop = await open(t, model);

		world.screen = "death";
		await until(() => model.results.some((result) => result.tool === "view_image"));
		await loop.stop();

		expect(model.heard).toEqual([expect.stringMatching(/^You died\. The death screen is frame \S+; view_image shows it\. The runtime pressed respawn\.$/)]);
		expect(world.taps).toEqual(["respawn"]);
		expect(model.results.find((result) => result.tool === "view_image")).toMatchObject({ isError: false, images: [{ mimeType: "image/png" }] });
		await t.stop();
	}, 60_000);

	test("stopping it during a long evaluation that holds control cancels the evaluation at once, and its keys go", async () => {
		const t = await simRuntime({ about: ABOUT });

		const model = scriptedModel((heard) =>
			heard === "User message: walk" ? [fauxToolCall("repl_eval", { code: `const { mcsdk } = await import("mcsdk"); for (let i = 0; i < 3; i++) await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 10_000 })`, takeControl: true, timeoutMs: 60_000 })] : [],
		);

		const loop = await open(t, model);

		await loop.deliver({ kind: "user", text: "walk" });
		await until(() => t.sim.heldKeys.includes("forward"));
		const stopping = performance.now();

		await loop.stop();

		expect(performance.now() - stopping).toBeLessThan(5000);
		expect(t.sim.heldKeys).toEqual([]);
		expect(readTrace(t.runtime.layout.trace).find((line) => line.kind === "tool-call" && line.name === "repl_eval")).toMatchObject({ status: "ok", attrs: { ok: false, error: "cancelled" } });
		await t.stop();
	}, 60_000);

	test("a reply that failed with a 429 is a turn with status error that names the error, and the retried reply follows it", async () => {
		const t = await simRuntime({ about: ABOUT });
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
		const models = createModels();
		const rateLimited = `429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`;

		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: rateLimited }), fauxAssistantMessage(fauxText("ok"))]);
		models.setProvider(faux.provider);
		const loop = await openMainLoop({ runtime: t.runtime, storage: new MemoryStorage(), models, model: MODEL, alias: "main", instructions: "You play.", startEnv: () => hostEnv(t.runtime.layout.workspace), disabled: [] });
		const turns = () => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn");

		await loop.deliver({ kind: "user", text: "walk" });
		await until(() => turns().length === 2);
		await loop.stop();

		expect(turns()).toMatchObject([
			{ status: "error", attrs: { stopReason: "error", error: rateLimited } },
			{ status: "ok", attrs: { stopReason: "stop", error: null } },
		]);
		await t.stop();
	}, 60_000);

	test("a tool whose runtime call throws still gets its tool-call span, with status error", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel((heard) => (heard === "User message: greet" ? [fauxToolCall("say", { text: "hello" })] : []));
		const runtime = { ...t.runtime, say: () => Promise.reject(new Error("the runtime socket closed")) };
		const loop = await openMainLoop({ runtime, storage: new MemoryStorage(), models: model.models, model: MODEL, alias: "main", instructions: "You play.", startEnv: () => hostEnv(runtime.layout.workspace), disabled: [] });

		await loop.deliver({ kind: "user", text: "greet" });
		await until(() => model.results.length > 0);
		await loop.stop();

		const trace = readTrace(t.runtime.layout.trace);
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const call = trace.find((line) => line.kind === "tool-call" && line.name === "say");

		expect(model.results).toEqual([{ tool: "say", text: expect.stringContaining("the runtime socket closed"), images: [], isError: true }]);
		expect(call).toMatchObject({ status: "error", attrs: { error: expect.stringContaining("the runtime socket closed") } });
		expect(turns.has(call?.parent ?? "none")).toBe(true);
		await t.stop();
	}, 60_000);

	test("parallel overlaps calls and keeps call order, images, failures and nested policy refusals", async () => {
		const t = await simRuntime({ about: ABOUT });
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		writeFileSync(join(t.runtime.layout.workspace, "crop.png"), png);

		const model = scriptedModel(() => [fauxToolCall("parallel", { tool_uses: [
			{ recipient_name: "repl_eval", parameters: { code: `await Bun.sleep(300); "slow"` } },
			{ recipient_name: "view_image", parameters: { path: "crop.png" } },
			{ recipient_name: "program_status", parameters: { job: "missing" } },
			{ recipient_name: "say", parameters: { text: "must not send" } },
			{ recipient_name: "parallel", parameters: { tool_uses: [] } },
		] })]);

		const loop = await open(t, model, ["say"]);

		try {
			await loop.deliver({ kind: "user", text: "parallel" });
			await until(() => model.results.length === 1);
			const result = model.results[0];
			expect(result).toMatchObject({ tool: "parallel", isError: true, images: [{ mimeType: "image/png", data: png.toString("base64") }] });
			expect(result?.text).toMatch(/\[0\] repl_eval[\s\S]*slow[\s\S]*\[1\] view_image[\s\S]*\[2\] program_status \(error\)[\s\S]*no job missing[\s\S]*\[3\] say \(error\)[\s\S]*ToolDisabled[\s\S]*\[4\] parallel \(error\)/);
			expect(t.sim.chat.sent).toEqual([]);
			const calls = readTrace(t.runtime.layout.trace).filter((line) => line.kind === "tool-call");
			const slow = calls.find((line) => line.name === "repl_eval");
			const image = calls.find((line) => line.name === "view_image");
			expect(Date.parse(image?.end ?? "")).toBeLessThan(Date.parse(slow?.end ?? ""));
			expect(Date.parse(image?.start ?? "")).toBeGreaterThanOrEqual(Date.parse(slow?.start ?? ""));
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	test("property: parallel preserves each result in input order for successful, invalid and policy-blocked calls", async () => {
		const t = await simRuntime({ about: ABOUT });
		let uses: ToolUse[] = [];
		const model = scriptedModel(() => [fauxToolCall("parallel", { tool_uses: uses })]);
		const loop = await open(t, model, ["say"]);
		let cases = 0;

		try {
			await hegel.testAsync(async (tc) => {
				const kinds = tc.draw(gs.arrays(gs.sampledFrom(["say", "program_status", "missing", "papercut"]), { minSize: 0, maxSize: 6 }));

				uses = kinds.map((recipient_name, i): ToolUse => ({ recipient_name, parameters: recipient_name === "say" ? { text: `blocked-${i}` } : recipient_name === "program_status" ? { job: `absent-${i}` } : recipient_name === "papercut" ? { summary: `report-${i}`, expected: "e", happened: "h" } : {} }));
				const before = model.results.length;

				await loop.deliver({ kind: "user", text: `case ${++cases}` });
				await until(() => model.results.length > before);
				const result = model.results[before];

				expect([...(result?.text.match(/\[\d+\] \w+/g) ?? [])]).toEqual(kinds.map((kind, i) => `[${i}] ${kind}`));
				expect(result?.isError).toBe(kinds.some((kind) => kind !== "papercut"));
				expect(result?.text.match(/ToolDisabled/g)?.length ?? 0).toBe(kinds.filter((kind) => kind === "say").length);
			}, { testCases: 15 });
			expect(t.sim.chat.sent).toEqual([]);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 60_000);

	describe("a disabled tool", () => {
		let t: SimRuntime;

		beforeAll(async () => {
			t = await simRuntime({ about: ABOUT });
		});

		afterAll(async () => {
			await t.stop();
		});

		test("property: stays listed, and any call of it returns ToolDisabled and changes nothing in the workspace, the jobs, the chat or the keys", async () => {
			let pending: Call[] = [];
			const model = scriptedModel(() => pending);
			const loop = await open(t, model, TOOL_NAMES);
			const { layout } = t.runtime;
			let cases = 0;

			const arbitraryCall = gs.sampledFrom<ToolName>([...TOOL_NAMES]).map((tool): Call => {
				switch (tool) {
					case "parallel":
						return fauxToolCall(tool, { tool_uses: [{ recipient_name: "say", parameters: { text: "planted" } }] });
					case "repl_eval":
						return fauxToolCall(tool, { code: `await Bun.write("planted.ts", "1"); await (await import("mcsdk")).mcsdk.core.say("planted")`, takeControl: true });
					case "program_run":
						return fauxToolCall(tool, { program: "walk.ts" });
					case "program_status":
					case "program_cancel":
						return fauxToolCall(tool, { job: "x-1" });
					case "papercut":
						return fauxToolCall(tool, { summary: "s", expected: "e", happened: "h" });
					case "say":
						return fauxToolCall(tool, { text: "planted" });
					case "view_image":
						return fauxToolCall(tool, { path: "walk.ts" });
					case "bash":
						return fauxToolCall(tool, { command: "touch planted" });
				}
			});

			t.write("walk.ts", WALK);

			await hegel.testAsync(
				async (tc) => {
					pending = tc.draw(gs.arrays(arbitraryCall, { minSize: 1, maxSize: 4 }));
					const before = model.answers();
					const results = model.results.length;

					await loop.deliver({ kind: "user", text: `case ${++cases}` });
					await until(() => model.answers() > before);

					expect(model.results.slice(results).map((result) => [result.tool, result.isError, result.text.includes("ToolDisabled")])).toEqual(pending.map((call) => [call.name, true, true]));
				},
				{ testCases: 15 },
			);
			await loop.stop();

			expect([...model.listed].sort()).toEqual([...TOOL_NAMES].sort());
			expect(readdirSync(layout.workspace)).toEqual(["walk.ts"]);
			expect(readdirSync(layout.jobs)).toEqual([]);
			expect(existsSync(layout.papercuts)).toBe(false);
			expect(t.sim.chat.sent).toEqual([]);
			expect(t.started).toEqual([]);
			expect(readTrace(layout.trace).filter((line) => line.kind === "game-action" || line.kind === "execution")).toEqual([]);
			expect(readTrace(layout.trace).filter((line) => line.kind === "tool-call").every((line) => line.status === "refused")).toBe(true);
		}, 120_000);
	});
});
