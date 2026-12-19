import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import type { HeartbeatListener } from "../src/heartbeats.ts";
import { type MainLoop, openMainLoop } from "../src/main-loop.ts";
import { runStarted } from "../src/main-loop/prompts.ts";
import type { Milestone } from "../src/run-facts.ts";
import type { NudgePacing } from "../src/stops.ts";
import { TOOL_NAMES, type ToolName } from "../src/tool-names.ts";
import { hostEnv, SIM_SET, type SimRuntime, untimed } from "./support.ts";

export type Call = ReturnType<typeof fauxToolCall>;

export const MODEL = { provider: "faux-main", modelId: "faux" } as const;

export const textOf = (message: Message): string =>
	message.role === "assistant" ? "" : !Array.isArray(message.content) ? message.content : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

/**
 * The main loop's model, scripted: each user message it is sent goes to `answer`, which returns the tool calls it makes; after their results it answers "ok" and ends its turn.
 * It keeps what it heard, the tool results it got with their images, and the tools each request listed. Its model takes `input`.
 */
export const scriptedModel = (answer: (heard: string) => Call[], input: ("text" | "image")[] = ["text", "image"]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input }] });
	const heard: string[] = [];
	const results: { tool: string; text: string; images: { mimeType: string; data: string }[]; isError: boolean }[] = [];
	const listed = new Set<string>();
	let answers = 0;

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);

		for (const message of context.messages) if (message.role === "system") for (const tool of message.toolsAdded ?? []) listed.add(tool.name);
		const last = context.messages.at(-1);

		for (const message of context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1))
			if (message.role === "toolResult")
				results.push({
					tool: message.toolName,
					text: textOf(message),
					images: message.content.flatMap((block) => (block.type === "image" ? [{ mimeType: block.mimeType, data: block.data }] : [])),
					isError: message.isError,
				});

		if (last?.role === "toolResult") {
			answers += 1;

			return fauxAssistantMessage(fauxText("ok"));
		}

		const said = last === undefined ? "" : untimed(textOf(last));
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

export const until = async (held: () => boolean, ms = 30_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

export const FRAME_PNG = new Uint8Array(readFileSync(join(import.meta.dir, "fixtures", "frame.png")));

export const WALK = `import { mcsdk } from "mcsdk";

await mcsdk.core.takeControl();
await mcsdk.core.move({ forward: 1, strafe: 0, durationMs: 1500 });
console.log("walked");
`;

export const open = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, disabled: readonly ToolName[] = []): Promise<MainLoop> =>
	openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 0,
		player: "lamo",
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled,
	});

export const NUDGE = "The run is still going:";

export const STOP_NOTE = "Text you write about stopping is read only after the run, not during it: say it once, then get back to work.";

/** A nudge in a run with an hour left, a player who holds nothing and no milestones. */
export const PLAIN_NUDGE = `${NUDGE} 1 hour left. Nothing of yours is running.\nHolding now: nothing.\n${STOP_NOTE}`;

/** Heartbeats a test fires by hand, through `hear()`, the main loop's listener (null once it stopped listening). */
export const handHeartbeats = () => {
	let hear: HeartbeatListener | null = null;

	return {
		listen: (next: HeartbeatListener | null) => {
			hear = next;
		},
		hear: () => hear,
	};
};

export const START = { kind: "run-started", objective: "Make a crafting table.", seconds: 3600 } as const;

export const RUN_STARTED = runStarted(START.objective, START.seconds);

/** A main loop with an hour of its run left. */
export const openTimed = (
	t: SimRuntime,
	model: ReturnType<typeof scriptedModel>,
	run: { act?: string; player?: string; milestones?: readonly Milestone[]; nudgePacing?: NudgePacing } = {},
): Promise<MainLoop> =>
	openMainLoop({
		act: run.act,
		nudgePacing: run.nudgePacing,
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => 3_600_000,
		player: run.player ?? null,
		milestones: run.milestones,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
		disabled: [],
	});

export const ABOUT = {
	harness: "programming-agent",
	objective: "walk",
	set: SIM_SET,
	mainModel: "main",
	timeCapS: 60,
	tools: { available: TOOL_NAMES, disabled: [] },
	imageWindow: IMAGE_WINDOW,
} as const;
