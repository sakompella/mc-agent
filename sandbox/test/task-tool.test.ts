import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type Models, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { type MainLoop, openMainLoop, type SandboxEnv } from "../src/main-loop.ts";
import { subagentTask } from "../src/main-loop/prompts.ts";
import { imageFree } from "../src/frames.ts";
import { hostEnv, readTrace, type SimRuntime, simRuntime, testerSays, untimed } from "./support.ts";

const MODEL = { provider: "faux-task", modelId: "faux" } as const;

const CHILD_PROMPT = "You are a subagent.";

/** How pi-durable puts a system prompt into a request. */
const instructions = (text: string): string => `<instructions>\n${text}\n</instructions>`;

const textOf = (message: Message): string =>
	message.role === "assistant" ? "" : !Array.isArray(message.content) ? message.content : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

/** One model request as the test sees it: the system prompt, the tools listed, the messages, and whether a task child sent it. */
type Request = { system: string; tools: string[]; messages: Message[]; child: boolean; signal: AbortSignal | undefined };

const requestOf = (context: TranscriptContext, signal: AbortSignal | undefined): Request => {
	const system = context.messages.find((message) => message.role === "system");
	const tools = context.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : []));

	return {
		system: system?.role === "system" ? (system.sections?.["instructions"] ?? "") : "",
		tools,
		messages: context.messages.filter((message) => message.role !== "system"),
		child: context.messages.some((message) => message.role === "user" && untimed(textOf(message)).startsWith("You are a subagent with task '")),
		signal,
	};
};

/** A model that answers each request with `answer`, keeping every request. */
const scripted = (answer: (request: Request) => AssistantMessage | Promise<AssistantMessage>) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text"] }] });
	const requests: Request[] = [];

	const respond = async (context: TranscriptContext, options?: { signal?: AbortSignal }): Promise<AssistantMessage> => {
		faux.appendResponses([respond]);
		const request = requestOf(context, options?.signal);

		requests.push(request);

		return answer(request);
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, requests };
};

const lastText = (request: Request): string => {
	const last = request.messages.at(-1);

	return last === undefined ? "" : untimed(textOf(last));
};

/** The tool results of the newest round of a request. */
const results = (request: Request) =>
	request.messages.slice(request.messages.findLastIndex((message) => message.role === "assistant") + 1).flatMap((message) => (message.role === "toolResult" ? [message] : []));

const found = <T>(value: T | undefined): T => {
	if (value === undefined) throw new Error("not found");

	return value;
};

/** The text of the first tool result of the newest round of `request`. */
const resultText = (request: Request | undefined): string => textOf(found(results(found(request))[0]));

const until = async (held: () => boolean, ms = 10_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

/** A main loop whose task children run on the host, each start of a child's environment kept in `childEnvs`; each cleanup first waits for `cleanupWait`. */
const open = (t: SimRuntime, models: Models, childEnvs: { cleanups: number }[], frames?: boolean, cleanupWait: () => Promise<void> = async () => undefined): Promise<MainLoop> =>
	openMainLoop({
		segmentPlayedMs: () => 0,
		playedMs: () => 0,
		leftMs: () => 0,
		player: "lamo",
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		subagentInstructions: CHILD_PROMPT,
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		startForkEnv: async (): Promise<SandboxEnv> => {
			const env = await hostEnv(t.runtime.layout.workspace, t.runtime.layout.forkSocket);
			const kept = { cleanups: 0 };
			const cleanup = env.cleanup.bind(env);

			childEnvs.push(kept);

			return Object.assign(env, {
				cleanup: async (...args: Parameters<typeof cleanup>) => {
					kept.cleanups += 1;
					await cleanupWait();

					return cleanup(...args);
				},
			});
		},
		disabled: [],
		frames,
	});

const task = (args: { prompt: string; description?: string; task_id?: string; fork?: boolean; background?: boolean }) => fauxToolCall("task", { description: "look around", ...args });

describe("the task tool", () => {
	test("with frames off, a task child's read refuses an image file and no request of the child or the main conversation carries an image", async () => {
		const t = await simRuntime();
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

		writeFileSync(join(t.runtime.layout.workspace, "frame.txt"), png);
		let asked = false;

		const model = scripted((request) => {
			if (request.child)
				return request.messages.at(-1)?.role === "toolResult"
					? fauxAssistantMessage(fauxText("no image"))
					: fauxAssistantMessage([fauxToolCall("read", { path: "frame.txt" })], { stopReason: "toolUse" });

			if (asked) return fauxAssistantMessage(fauxText("ok"));
			asked = true;

			return fauxAssistantMessage([task({ prompt: "look at frame.txt" })], { stopReason: "toolUse" });
		});

		const loop = await open(t, imageFree(model.models), [], false);

		await loop.deliver(testerSays("go"));
		await until(() => model.requests.some((request) => !request.child && request.messages.at(-1)?.role === "toolResult"));
		await loop.stop();

		const childRead = found(model.requests.find((request) => request.child && request.messages.at(-1)?.role === "toolResult"));

		expect(resultText(childRead)).toStartWith("FramesOff: frame.txt is an image");
		expect(
			model.requests
				.flatMap((request) => request.messages)
				.some((message) => message.role !== "assistant" && Array.isArray(message.content) && message.content.some((block) => block.type === "image")),
		).toBe(false);
		await t.stop();
	}, 60_000);

	test("a fresh child starts from its task alone, a forked one from the main conversation; task_id resumes a child; fork with task_id and a nested call are refused", async () => {
		const t = await simRuntime();
		const childEnvs: { cleanups: number }[] = [];
		let round = 0;

		const model = scripted((request) => {
			if (request.child) {
				const said = lastText(request);

				if (said === subagentTask("fork it")) return fauxAssistantMessage([task({ prompt: "nested" })], { stopReason: "toolUse" });

				if (request.messages.at(-1)?.role === "toolResult") return fauxAssistantMessage(fauxText("fork answer"));

				return fauxAssistantMessage(fauxText(said === "and more" ? "more answer" : "fresh answer"));
			}

			if (request.messages.at(-1)?.role !== "toolResult" && round > 0) return fauxAssistantMessage(fauxText("ok"));
			round += 1;

			const calls = [
				[task({ prompt: "read the docs" }), task({ prompt: "bad", task_id: "task-1", fork: true })],
				[task({ prompt: "fork it", fork: true })],
				[task({ prompt: "and more", task_id: "task-1" })],
			][round - 1];

			return calls === undefined ? fauxAssistantMessage(fauxText("ok")) : fauxAssistantMessage(calls, { stopReason: "toolUse" });
		});

		const loop = await open(t, model.models, childEnvs);
		let trace: ReturnType<typeof readTrace> = [];

		try {
			await loop.deliver(testerSays("go"));
			await until(() => round === 4);
		} finally {
			expect(await loop.stop()).toEqual([]);
			trace = readTrace(t.runtime.layout.trace);
			await t.stop();
		}

		const main = model.requests.filter((request) => !request.child);
		const children = model.requests.filter((request) => request.child);
		const fresh = children.find((request) => request.messages.length === 1);
		const forked = children.find((request) => lastText(request) === subagentTask("fork it"));

		expect(results(found(main[1])).map((result) => [textOf(result), result.isError])).toEqual([
			['<task id="task-1" state="completed">\n<task_result>\nfresh answer\n</task_result>\n</task>', false],
			["fork starts a new task: it can't be given with task_id.", true],
		]);
		expect(fresh).toMatchObject({ system: instructions(CHILD_PROMPT), messages: [{ role: "user" }] });
		expect(lastText(found(fresh))).toBe("You are a subagent with task 'read the docs'");
		expect(found(fresh).tools.toSorted()).toEqual(["bash", "edit", "read", "write"]);
		expect(forked?.system).toBe(instructions("You play."));
		expect(forked?.tools).toContain("task");
		expect(forked?.messages.map((message) => untimed(textOf(message)))).toContain("Chat from tester: go");
		expect(resultText(children.find((request) => request.messages.at(-1)?.role === "toolResult"))).toBe("Subagents can't start subagents: only the main agent can use the task tool.");
		expect(resultText(main[2])).toBe('<task id="task-2" state="completed">\n<task_result>\nfork answer\n</task_result>\n</task>');

		const resumed = children.find((request) => lastText(request) === "and more");

		expect(resumed?.messages.map((message) => (message.role === "assistant" ? message.content : untimed(textOf(message))))).toEqual([
			"You are a subagent with task 'read the docs'",
			[expect.objectContaining({ type: "text", text: "fresh answer" })],
			"and more",
		]);
		expect(resultText(main[3])).toBe('<task id="task-1" state="completed">\n<task_result>\nmore answer\n</task_result>\n</task>');
		expect(childEnvs.map((env) => env.cleanups)).toEqual([1, 1, 1]);

		expect(trace.filter((line) => line.kind === "turn" && line.name === "task").map((line) => line.attrs.task)).toEqual(["task-1", "task-2", "task-2", "task-1"]);
	});

	test("a background child answers at once, and its end arrives as a message", async () => {
		const t = await simRuntime();
		const release = Promise.withResolvers<void>();
		let ended = "";

		const model = scripted(async (request) => {
			if (request.child) {
				await release.promise;

				return fauxAssistantMessage(fauxText("background answer"));
			}

			const said = lastText(request);

			if (said === "Chat from tester: go") return fauxAssistantMessage([task({ prompt: "work alone", background: true, description: "work alone" })], { stopReason: "toolUse" });

			if (request.messages.at(-1)?.role === "user" && said.startsWith("<task ")) ended = said;

			return fauxAssistantMessage(fauxText("ok"));
		});

		const loop = await open(t, model.models, []);

		try {
			await loop.deliver(testerSays("go"));
			await until(() => model.requests.some((request) => results(request).length > 0));
			release.resolve();
			await until(() => ended !== "");
		} finally {
			expect(await loop.stop()).toEqual([]);
			await t.stop();
		}

		expect(resultText(model.requests.find((request) => !request.child && results(request).length > 0))).toStartWith(
			'<task id="task-1" state="running">\n<summary>Background task started</summary>\n<task_result>\nThe task is working in the background.',
		);
		expect(ended).toBe('<task id="task-1" state="completed">\n<summary>Background task completed: work alone</summary>\n<task_result>\nbackground answer\n</task_result>\n</task>');
	});

	test("a task resumed while its turn ends and its container goes is refused, and starts no turn without a container", async () => {
		const t = await simRuntime();
		const childEnvs: { cleanups: number }[] = [];
		const cleanupHeld = Promise.withResolvers<void>();
		let resumed: Request | undefined;
		let ended = "";

		const model = scripted(async (request) => {
			if (request.child) return fauxAssistantMessage(fauxText(request.messages.at(-1)?.role === "toolResult" ? "listed" : "first answer"));

			const said = lastText(request);

			if (said === "Chat from tester: go") return fauxAssistantMessage([task({ prompt: "work alone", background: true })], { stopReason: "toolUse" });

			if (resumed === undefined && results(request).length > 0) {
				await until(() => childEnvs[0]?.cleanups === 1);
				resumed = request;

				return fauxAssistantMessage([task({ prompt: "more", task_id: "task-1" })], { stopReason: "toolUse" });
			}

			if (said.startsWith("<task ")) ended = said;

			return fauxAssistantMessage(fauxText("ok"));
		});

		const loop = await open(t, model.models, childEnvs, undefined, () => (childEnvs.length === 1 ? cleanupHeld.promise : Promise.resolve()));

		try {
			await loop.deliver(testerSays("go"));
			await until(() => model.requests.filter((request) => !request.child && results(request).length > 0).length === 2);
			cleanupHeld.resolve();
			await until(() => ended !== "");
		} finally {
			expect(await loop.stop()).toEqual([]);
			await t.stop();
		}

		const refusal = results(found(model.requests.findLast((request) => !request.child && results(request).length > 0)))[0];

		expect(refusal?.isError).toBe(true);
		expect(model.requests.filter((request) => request.child).map(lastText)).toEqual(["You are a subagent with task 'work alone'"]);
		expect(childEnvs).toEqual([{ cleanups: 1 }]);
	});

	test("a background child whose container fails to end still has its end arrive, as a failure", async () => {
		const t = await simRuntime();
		let ended = "";

		const model = scripted((request) => {
			if (request.child) return fauxAssistantMessage(fauxText("background answer"));
			const said = lastText(request);

			if (said === "Chat from tester: go") return fauxAssistantMessage([task({ prompt: "work alone", background: true })], { stopReason: "toolUse" });

			if (said.startsWith("<task ")) ended = said;

			return fauxAssistantMessage(fauxText("ok"));
		});

		const loop = await open(t, model.models, [], undefined, async () => {
			throw new Error("the container did not end");
		});

		try {
			await loop.deliver(testerSays("go"));
			await until(() => ended !== "");
		} finally {
			await loop.stop();
			await t.stop();
		}

		expect(ended).toContain('state="error"');
	});

	test("the run's end aborts a child that is working and ends its container", async () => {
		const t = await simRuntime();
		const childEnvs: { cleanups: number }[] = [];
		let childSignal: AbortSignal | undefined;

		const model = scripted(async (request) => {
			if (request.child) {
				childSignal = request.signal;
				await new Promise<void>((resolve) => (request.signal?.aborted === true ? resolve() : request.signal?.addEventListener("abort", () => resolve(), { once: true })));

				return fauxAssistantMessage(fauxText("cancelled"), { stopReason: "aborted" });
			}

			return lastText(request) === "Chat from tester: go" ? fauxAssistantMessage([task({ prompt: "never ends", background: true })], { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText("ok"));
		});

		const loop = await open(t, model.models, childEnvs);

		try {
			await loop.deliver(testerSays("go"));
			await until(() => childSignal !== undefined);
		} finally {
			expect(await loop.stop()).toEqual([]);
			await t.stop();
		}

		expect(childSignal?.aborted).toBe(true);
		expect(childEnvs).toEqual([{ cleanups: 1 }]);
	});
});
