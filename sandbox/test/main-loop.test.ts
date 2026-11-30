import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { BashRecord } from "../src/bash.ts";
import { MainLoopNotOpened, openMainLoop } from "../src/main-loop.ts";
import { subagentPrompt, systemPrompt } from "../src/main-loop/prompts.ts";
import { WIKI_POINTER } from "../src/knowledge.ts";
import { TOOL_NAMES, type ToolName } from "../src/tool-names.ts";
import { hostEnv, readTrace, SIM_IMAGE_ID, type SimRuntime, simRuntime, testerSays } from "./support.ts";
import { RATE_LIMIT_POLICY } from "../src/models/rate-limit.ts";
import { ABOUT, type Call, MODEL, WALK, open, scriptedModel, until } from "./main-loop-support.ts";

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("its tools write, run, edit and read files; a chat message arrives while a program runs, and its bash command's end arrives as an event; the trace, the manifest and the records follow", async () => {
		const t = await simRuntime({ about: ABOUT });
		let endAtChat: BashRecord["end"] | "unread" = "unread";

		const model = scriptedModel((heard) => {
			if (heard.startsWith("Chat from tester: walk"))
				return [fauxToolCall("write", { path: "walk.ts", content: WALK }), fauxToolCall("bash", { command: `${process.execPath} run walk.ts`, async: true })];

			if (heard.startsWith("Chat from aditya")) {
				const record: BashRecord = JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8"));

				endAtChat = record.end;

				return [fauxToolCall("edit", { path: "walk.ts", edits: [{ oldText: "walked", newText: "walked far" }] })];
			}

			if (heard.startsWith("bash 1 ended")) return [fauxToolCall("read", { path: "walk.ts", offset: 5 })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("walk"));
		await until(() => t.sim.heldKeys.includes("forward"));
		t.sim.chat.arrive("aditya", "hello there");
		await until(() => model.heard.some((heard) => heard.startsWith("bash 1 ended")) && model.results.some((result) => result.tool === "read"));
		await loop.stop();
		await t.runtime.stop({ ended: "stopped" });

		expect(model.heard).toEqual([
			"Chat from tester: walk",
			"Chat from aditya: hello there",
			expect.stringMatching(/^bash 1 ended: ran \d+\.\d s, exit code 0\. Output \(tail of \S+\/\.bash\/1\.log\):\nwalked\n$/),
		]);
		expect(endAtChat).toBeNull();
		expect(model.results.find((result) => result.tool === "bash")?.text).toStartWith("running, id 1.");
		expect(model.results.find((result) => result.tool === "read")).toMatchObject({ isError: false, text: 'console.log("walked far");\n' });

		const trace = readTrace(t.runtime.layout.trace);
		const calls = trace.filter((line) => line.kind === "tool-call");
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const record = JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8"));

		expect(calls.map((line) => [line.name, line.status, line.attrs.path ?? null])).toEqual([
			["write", "ok", "walk.ts"],
			["bash", "ok", null],
			["edit", "ok", "walk.ts"],
			["read", "ok", "walk.ts"],
		]);
		expect(calls.every((line) => line.parent !== null && turns.has(line.parent))).toBe(true);
		expect(record).toMatchObject({ id: 1, mode: "async", parent: calls[1]?.span, end: { status: { kind: "exited", code: 0 }, event: true } });
		expect(trace.find((line) => line.kind === "execution")).toMatchObject({
			parent: record.span,
			attrs: { program: join(t.runtime.layout.workspace, "walk.ts"), source: new Bun.CryptoHasher("sha256").update(WALK).digest("hex") },
		});
		expect(new Set(trace.map((line) => line.span)).size).toBe(trace.length);

		const { layout } = t.runtime;
		const manifest = JSON.parse(readFileSync(layout.manifest, "utf8"));

		expect(manifest).toMatchObject({
			run: "run-1",
			status: "finished",
			harness: "programming-agent",
			mainModel: "main",
			objective: "walk",
			outcome: { ended: "stopped" },
			models: {},
			limits: { spendUsd: 5, modelCallsInFlight: 4, modelCallsInFlightPerExecution: 2, logRecords: 10_000, logBytes: 50_000_000, timeCapS: 60 },
			switches: { heightGrid: false, crosshair: false, entities: false },
			versions: { imageId: SIM_IMAGE_ID },
			tools: { available: [...TOOL_NAMES], disabled: [] },
			pause: RATE_LIMIT_POLICY,
		});
		expect(Date.parse(manifest.endedAt)).toBeGreaterThanOrEqual(Date.parse(manifest.startedAt));
		expect(readFileSync(join(layout.savedWorkspace, "walk.ts"), "utf8")).toBe(WALK.replace("walked", "walked far"));
		expect(readFileSync(layout.conversation, "utf8")).toContain(`[call bash] {"command":"${process.execPath} run walk.ts","async":true}`);
		t.remove();
	}, 60_000);

	test("a reply that failed with a 429 is a turn with status error that names the error, and the retried reply follows it", async () => {
		const t = await simRuntime({ about: ABOUT });
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
		const models = createModels();
		const rateLimited = `429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}`;

		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: rateLimited }), fauxAssistantMessage(fauxText("ok"))]);
		models.setProvider(faux.provider);

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace),
			disabled: [],
		});

		const turns = () => readTrace(t.runtime.layout.trace).filter((line) => line.kind === "turn");

		await loop.deliver(testerSays("walk"));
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
		const model = scriptedModel((heard) => (heard === "Chat from tester: greet" ? [fauxToolCall("bash", { command: "true" })] : []));

		const failing = async () =>
			Object.assign(await hostEnv(t.runtime.layout.workspace), {
				exec: () => {
					throw new Error("the environment's channel closed");
				},
			});

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: failing,
			disabled: [],
		});

		await loop.deliver(testerSays("greet"));
		await until(() => model.results.length > 0);
		await loop.stop();

		const trace = readTrace(t.runtime.layout.trace);
		const turns = new Set(trace.filter((line) => line.kind === "turn").map((line) => line.span));
		const call = trace.find((line) => line.kind === "tool-call" && line.name === "bash");

		expect(model.results).toEqual([{ tool: "bash", text: expect.stringContaining("the environment's channel closed"), images: [], isError: true }]);
		expect(call).toMatchObject({ status: "error", attrs: { error: expect.stringContaining("the environment's channel closed") } });
		expect(turns.has(call?.parent ?? "none")).toBe(true);
		await t.stop();
	}, 60_000);

	test("property: the calls of one message run at once, but those of a message with a bash call run one after another in call order, and bash sees the writes before it", async () => {
		const t = await simRuntime({ about: ABOUT });
		let pending: Call[] = [];
		const model = scriptedModel(() => pending);

		const slowReads = async () => {
			const env = await hostEnv(t.runtime.layout.workspace);
			const openReader = env.openBinaryReader.bind(env);

			return Object.assign(env, { openBinaryReader: async (...args: Parameters<typeof openReader>) => (await Bun.sleep(200), openReader(...args)) });
		};

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: slowReads,
			disabled: [],
		});

		const log = join(t.runtime.layout.workspace, "order.log");
		let cases = 0;

		t.write("note.txt", "kept\n");

		try {
			await hegel.testAsync(
				async (tc) => {
					const kinds = tc.draw(gs.arrays(gs.sampledFrom(["read", "write", "bash"] as const), { minSize: 2, maxSize: 5 }));

					pending = kinds.map((kind, i) =>
						kind === "read"
							? fauxToolCall("read", { path: "note.txt" })
							: kind === "write"
								? fauxToolCall("write", { path: "w.txt", content: `${i}` })
								: fauxToolCall("bash", { command: `echo "$(cat w.txt 2>/dev/null) ${i}" >> order.log` }),
					);
					rmSync(log, { force: true });
					rmSync(join(t.runtime.layout.workspace, "w.txt"), { force: true });
					const before = { results: model.results.length, trace: readTrace(t.runtime.layout.trace).length };

					await loop.deliver(testerSays(`case ${++cases}`));
					await until(() => model.results.length >= before.results + kinds.length);

					const spans = readTrace(t.runtime.layout.trace)
						.slice(before.trace)
						.filter((line) => line.kind === "tool-call")
						.map((line) => ({ name: line.name, start: Date.parse(line.start), end: Date.parse(line.end ?? "") }));

					expect(model.results.slice(before.results).map((result) => result.tool)).toEqual(kinds);

					if (kinds.includes("bash")) {
						const lastWrite = (i: number) => kinds.slice(0, i).lastIndexOf("write");

						expect(spans.toSorted((a, b) => a.start - b.start).map((span) => span.name)).toEqual(kinds);
						expect(spans.toSorted((a, b) => a.start - b.start).every((span, i, all) => i === 0 || span.start >= (all[i - 1]?.end ?? Infinity))).toBe(true);
						expect(readFileSync(log, "utf8")).toBe(kinds.flatMap((kind, i) => (kind === "bash" ? [`${lastWrite(i) === -1 ? "" : lastWrite(i)} ${i}\n`] : [])).join(""));
					} else {
						const reads = spans.filter((span) => span.name === "read");

						if (reads.length > 1) expect(Math.max(...reads.map((span) => span.start))).toBeLessThan(Math.min(...reads.map((span) => span.end)));
					}
				},
				{ testCases: 15 },
			);
		} finally {
			await loop.stop();
			await t.stop();
		}
	}, 120_000);

	describe("a disabled tool", () => {
		let t: SimRuntime;

		beforeAll(async () => {
			t = await simRuntime({ about: ABOUT });
		});

		afterAll(async () => {
			await t.stop();
		});

		test("property: stays listed, and any call of it returns ToolDisabled and changes nothing in the workspace, the bash records, the papercut log, the chat or the keys", async () => {
			let pending: Call[] = [];
			const model = scriptedModel(() => pending);
			const loop = await open(t, model, TOOL_NAMES);
			const { layout } = t.runtime;
			let cases = 0;

			const arbitraryCall = gs.sampledFrom<ToolName>([...TOOL_NAMES]).map((tool): Call => {
				switch (tool) {
					case "read":
						return fauxToolCall(tool, { path: "walk.ts" });
					case "write":
						return fauxToolCall(tool, { path: "planted.ts", content: "1" });
					case "edit":
						return fauxToolCall(tool, { path: "walk.ts", edits: [{ oldText: "walked", newText: "planted" }] });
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

					await loop.deliver(testerSays(`case ${++cases}`));
					await until(() => model.answers() > before);

					expect(model.results.slice(results).map((result) => [result.tool, result.isError, result.text.includes("ToolDisabled")])).toEqual(pending.map((call) => [call.name, true, true]));
				},
				{ testCases: 15 },
			);
			await loop.stop();

			expect([...model.listed].sort()).toEqual([...TOOL_NAMES, "task"].sort());
			expect(readdirSync(layout.workspace).sort()).toEqual(["code", "docs", "events.jsonl", "notes", "skills", "walk.ts"]);
			expect(readFileSync(join(layout.workspace, "walk.ts"), "utf8")).toBe(WALK);
			expect(readdirSync(layout.bash)).toEqual([]);
			expect(existsSync(layout.papercuts)).toBe(false);
			expect(t.sim.chat.sent).toEqual([]);
			expect(readTrace(layout.trace).filter((line) => line.kind === "game-action" || line.kind === "execution")).toEqual([]);
			expect(
				readTrace(layout.trace)
					.filter((line) => line.kind === "tool-call")
					.every((line) => line.status === "refused"),
			).toBe(true);
		}, 120_000);
	});
});

describe("the agent's own docs and code folders", () => {
	const seedDir = (): string => {
		const dir = mkdtempSync(join(tmpdir(), "knowledge-seed-"));

		mkdirSync(join(dir, "docs"));
		mkdirSync(join(dir, "code", "moves"), { recursive: true });
		writeFileSync(join(dir, "code", "moves", "walk.ts"), WALK);
		writeFileSync(join(dir, "docs", "doors.md"), "doors open with use\n");
		writeFileSync(join(dir, "notes.txt"), "outside the folder\n");

		return dir;
	};

	const play = async (more: { knowledgeSeed?: string }) => {
		const t = await simRuntime({ about: ABOUT, ...more });
		const model = scriptedModel((heard) => (heard.startsWith("Chat from tester") ? [fauxToolCall("bash", { command: "ls -AR docs code; echo learned > docs/new.md" })] : []));
		const loop = await open(t, model);

		await loop.deliver(testerSays("look"));
		await until(() => model.results.some((result) => result.tool === "bash"));
		await loop.stop();
		await t.runtime.stop({ ended: "stopped" });

		return { t, listing: model.results.find((result) => result.tool === "bash")?.text ?? "", manifest: JSON.parse(readFileSync(t.runtime.layout.manifest, "utf8")) };
	};

	test("start with the SDK's readme and the example program in a run, which the manifest records, and what the agent writes there is kept with the workspace", async () => {
		const { t, listing, manifest } = await play({});

		try {
			expect(listing).toEndWith(
				"code:\nalert.ts\nhold-until.ts\ninventory.ts\nmain.ts\nmine.ts\npackage.json\nstatus.ts\ntsconfig.json\nwalk-until.ts\nwatch-damage.ts\n\ndocs:\nHARNESS.md\nREADME.md\n",
			);
			expect(manifest.knowledge).toEqual({ seedSha256: null });
			expect(readFileSync(join(t.runtime.layout.savedWorkspace, "docs", "new.md"), "utf8")).toBe("learned\n");
		} finally {
			t.remove();
		}
	}, 60_000);

	test("hold the seed's docs and code, the SDK's readme and no example program when the run was seeded, with the hash of what was seeded in the manifest, and leave the seed as it was", async () => {
		const seed = seedDir();
		const { t, listing, manifest } = await play({ knowledgeSeed: seed });

		try {
			expect(listing).toContain("walk.ts");
			expect(listing).toContain("doors.md");
			expect(listing).not.toContain("notes.txt");
			expect(manifest.knowledge.seedSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(listing).toContain("README.md");
			expect(listing).not.toContain("main.ts");
			expect(readdirSync(join(seed, "docs"))).toEqual(["doors.md"]);
		} finally {
			t.remove();
			rmSync(seed, { recursive: true });
		}
	}, 60_000);
});

test("a main loop that fails to open after its environment started cleans the environment up once and stops taking forks", async () => {
	const t = await simRuntime({ about: ABOUT });
	const storage = new MemoryStorage();
	let cleanups = 0;

	storage.scanTasks = async () => {
		throw new Error("the session store failed");
	};

	try {
		const opening = openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage,
			models: scriptedModel(() => []).models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			disabled: [],
			startEnv: async () => Object.assign(await hostEnv(t.runtime.layout.workspace), { cleanup: async () => void (cleanups += 1) }),
		});

		await expect(opening).rejects.toThrow("the session store failed");
		expect(cleanups).toBe(1);
		expect(await t.runtime.forks.start({ fork: "f", execution: "x", parent: "p", task: "t" })).toMatchObject({ error: { message: "the main conversation is not running" } });
	} finally {
		await t.stop();
	}
});

test("a main loop whose cleanup fails after a failed opening keeps both the opening's error and the failed cleanup step", async () => {
	const t = await simRuntime({ about: ABOUT });
	const storage = new MemoryStorage();

	storage.scanTasks = async () => {
		throw new Error("the session store failed");
	};

	try {
		const opening = openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage,
			models: scriptedModel(() => []).models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			disabled: [],
			startEnv: async () =>
				Object.assign(await hostEnv(t.runtime.layout.workspace), {
					cleanup: async () => {
						throw new Error("the environment would not stop");
					},
				}),
		});

		await expect(opening).rejects.toBeInstanceOf(MainLoopNotOpened);
		await expect(opening).rejects.toMatchObject({ message: "the session store failed", failures: [{ step: "environment", message: "the environment would not stop" }] });
	} finally {
		await t.stop();
	}
});

test("the system prompts of the main conversation and of a task child name /work/wiki only in a run that has the wiki, and are the same otherwise", () => {
	const sentence = ` ${WIKI_POINTER}`;

	expect(systemPrompt("lamo")).not.toContain("/work/wiki");
	expect(subagentPrompt("lamo")).not.toContain("/work/wiki");
	expect(systemPrompt("lamo", undefined, { wiki: true })).toContain(sentence);
	expect(systemPrompt("lamo", undefined, { wiki: true }).replace(sentence, "")).toBe(systemPrompt("lamo"));
	expect(subagentPrompt("lamo", { wiki: true })).toContain(sentence);
	expect(subagentPrompt("lamo", { wiki: true }).replace(sentence, "")).toBe(subagentPrompt("lamo"));
});
