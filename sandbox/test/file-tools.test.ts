import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { ContainerExecutionEnv } from "../src/container-env.ts";
import { brokerSocketAt, checkPodman, hostPath, imageRef, unshare, workspaceUnder } from "../src/launcher.ts";
import { openMainLoop, type SandboxEnv } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import { parsePapercutLine } from "../src/runtime.ts";
import { World } from "./sim/world.ts";
import { readTrace, SIM_SET, simRuntime, statePodman, testerSays, untimed } from "./support.ts";
import sandboxImage from "../image.json";
import mcsdkPackage from "../../mcsdk/package.json";

type Call = ReturnType<typeof fauxToolCall>;

const IMAGE = process.env.LAMO_SANDBOX_BUN_IMAGE ?? `${sandboxImage.name}:${sandboxImage.tag}`;

const podman = await checkPodman(process.env);

const available = podman.isOk() && (await statePodman(["image", "exists", IMAGE])).code === 0;

if (!available) console.warn(`SKIPPED file tools and papercut container tests: ${podman.isErr() ? podman.error.message : "build and load the runtime image"}`);

const MODEL = { provider: "faux-files", modelId: "faux" } as const;

const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

const textOf = (message: Message): string => (message.role === "assistant" ? "" : messageText(message.content));

/** A model that answers each user message with the calls `answer` gives for it, one call per turn in order, and keeps every tool result with its images. */
const scriptedModel = (answer: (heard: string) => Call[]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
	const results: { tool: string; text: string; images: string[]; isError: boolean }[] = [];
	let queued: Call[] = [];

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult")
			results.push({ tool: last.toolName, text: textOf(last), images: last.content.flatMap((block) => (block.type === "image" ? [block.data] : [])), isError: last.isError });
		else if (last !== undefined) queued = answer(untimed(textOf(last)));
		const next = queued.shift();

		return next === undefined ? fauxAssistantMessage(fauxText("ok")) : fauxAssistantMessage([next], { stopReason: "toolUse" });
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, results };
};

const until = async (held: () => boolean, ms = 30_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(20);

	if (!held()) throw new Error("timed out waiting");
};

const SAVE_FRAME = `import { mcsdk } from "mcsdk";

const seen = await mcsdk.core.observe();

if (seen.isOk()) await Bun.write("/work/frame.png", Buffer.from(seen.value.png, "base64"));
console.log(seen.isOk() ? "saved" : seen.error.kind);
`;

describe.skipIf(!available)("the main loop's file tools and the papercut command, in a sandbox container on the run's broker", () => {
	test("write, edit and read act on /work; read shows a frame a program saved; papercut runs by name and its report is stamped, with the parent its execution claimed, where the sandbox cannot read it", async () => {
		const t = await simRuntime(
			{ about: { harness: "programming-agent", objective: "files", set: SIM_SET, mainModel: "main", timeCapS: 60, tools: null, imageWindow: IMAGE_WINDOW } },
			new World(),
			FRAME_PNG,
		);

		const { layout } = t.runtime;

		const spec = {
			workspace: workspaceUnder(t.root, layout.workspace).unwrap(),
			sdk: hostPath(layout.sdk).unwrap(),
			libraries: hostPath(layout.libraries).unwrap(),
			brokerSocket: brokerSocketAt(layout.socket).unwrap(),
			image: imageRef(IMAGE).unwrap(),
		};

		const envs: ContainerExecutionEnv[] = [];

		const startEnv = async (): Promise<SandboxEnv> => {
			const env = await ContainerExecutionEnv.start(spec);

			envs.push(env);

			return env;
		};

		const model = scriptedModel((heard) =>
			heard === "Chat from tester: go"
				? [
						fauxToolCall("write", { path: "/work/save.ts", content: SAVE_FRAME }),
						fauxToolCall("edit", { path: "/work/save.ts", edits: [{ oldText: '"saved"', newText: '"frame saved"' }] }),
						fauxToolCall("bash", { command: "bun run save.ts" }),
						fauxToolCall("read", { path: "/work/frame.png" }),
						fauxToolCall("read", { path: "/work/save.ts", offset: 6 }),
						fauxToolCall("bash", { command: 'ls -l /usr/bin/env >/dev/null && command -v papercut && papercut "walk has no distance" --expected "a distance" --happened "only Applied"' }),
						fauxToolCall("bash", { command: "papercut; echo $?; find / -name papercut.jsonl 2>/dev/null | wc -l" }),
					]
				: [],
		);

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
			startEnv,
			disabled: [],
		});

		try {
			await loop.deliver(testerSays("go"));
			await until(() => model.results.length === 7);
			await loop.stop();

			const [write, edit, run, frame, source, papercut, unread] = model.results;

			expect([write, edit, run, frame, source, papercut, unread].map((result) => result?.isError)).toEqual([false, false, false, false, false, false, false]);
			expect(run?.text).toContain("frame saved");
			expect(frame?.images).toEqual([Buffer.from(FRAME_PNG).toString("base64")]);
			expect(source?.text).toBe('console.log(seen.isOk() ? "frame saved" : seen.error.kind);\n');
			expect(papercut?.text).toMatch(/\/bin\/papercut\nrecorded\n$/);
			expect(unread?.text).toMatch(/usage: papercut[\s\S]*\n2\n0\n$/);

			const trace = readTrace(layout.trace);
			const bash = trace.filter((line) => line.kind === "bash");

			const filed = readFileSync(layout.papercuts, "utf8")
				.trim()
				.split("\n")
				.map((line) => parsePapercutLine(line).unwrap());

			const execution = trace.find((line) => line.kind === "execution" && line.execution === filed[0]?.stamp.execution);

			expect<unknown>(filed).toEqual([
				{
					schemaVersion: 1,
					stamp: { run: "run-1", execution: expect.any(String), span: trace.find((line) => line.kind === "papercut")?.span, phase: "play", sdk: mcsdkPackage.version, at: expect.any(String) },
					claimed: { parent: bash[1]?.span },
					report: { summary: "walk has no distance", expected: "a distance", happened: "only Applied", reproduce: null },
				},
			]);
			expect(execution).toMatchObject({ parent: bash[1]?.span, attrs: { program: "/node_modules/mcsdk/commands/papercut.ts" } });
			expect(trace.filter((line) => line.kind === "tool-call").map((line) => line.name)).toEqual(["write", "edit", "bash", "read", "read", "bash", "bash"]);
		} finally {
			await loop.stop();
			await Promise.all(envs.map((env) => env.cleanup(BACKGROUND_CONTEXT)));
			await t.runtime.stop();
			(await unshare(["rm", "-rf", layout.workspace])).unwrap();
			t.remove();
		}
	}, 120_000);
});
