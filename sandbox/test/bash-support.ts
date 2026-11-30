import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_WINDOW } from "../src/image-window.ts";
import { BASH_WAIT_MS, type BashRecord, parseBashRecord } from "../src/bash.ts";
import { type MainLoop, openMainLoop, type SandboxEnv } from "../src/main-loop.ts";
import { messageText } from "../src/records.ts";
import { TOOL_NAMES } from "../src/tool-names.ts";
import { SIM_SET, type SimRuntime, untimed } from "./support.ts";

export type Call = ReturnType<typeof fauxToolCall>;

const MODEL = { provider: "faux-bash", modelId: "faux" } as const;

export const ABOUT = {
	harness: "programming-agent",
	objective: "bash",
	set: SIM_SET,
	mainModel: "main",
	timeCapS: 60,
	tools: { available: TOOL_NAMES, disabled: [] },
	imageWindow: IMAGE_WINDOW,
} as const;

const textOf = (message: Message): string => (message.role === "assistant" ? "" : messageText(message.content));

/** A model that answers the user messages since its last reply with the calls `answer` gives for each, and keeps what it heard and every tool result. */
export const scriptedModel = (answer: (heard: string) => Call[]) => {
	const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }] });
	const heard: string[] = [];
	const results: { text: string; isError: boolean }[] = [];

	const respond = (context: TranscriptContext): AssistantMessage => {
		faux.appendResponses([respond]);
		const fresh = context.messages.slice(context.messages.findLastIndex((m) => m.role === "assistant") + 1);

		for (const message of fresh) if (message.role === "toolResult") results.push({ text: textOf(message), isError: message.isError });
		const said = fresh.flatMap((message) => (message.role === "user" ? [untimed(textOf(message))] : []));

		heard.push(...said);
		const calls = said.flatMap(answer);

		return calls.length > 0 ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage(fauxText("ok"));
	};

	faux.setResponses([respond]);
	const models = createModels();

	models.setProvider(faux.provider);

	return { models, heard, results };
};

export const until = async (held: () => boolean, ms = 20_000): Promise<void> => {
	const end = performance.now() + ms;

	while (!held() && performance.now() < end) await Bun.sleep(10);

	if (!held()) throw new Error("timed out waiting");
};

export const open = (t: SimRuntime, model: ReturnType<typeof scriptedModel>, startEnv: () => Promise<SandboxEnv>, bashWaitMs = BASH_WAIT_MS, leftMs = 0): Promise<MainLoop> =>
	openMainLoop({
		playedMs: () => 0,
		segmentPlayedMs: () => 0,
		leftMs: () => leftMs,
		player: null,
		objective: "Make a crafting table.",
		runtime: t.runtime,
		storage: new MemoryStorage(),
		models: model.models,
		model: MODEL,
		alias: "main",
		instructions: "You play.",
		disabled: [],
		startEnv,
		bashWaitMs,
	});

export const records = (t: SimRuntime): BashRecord[] =>
	readdirSync(t.runtime.layout.bash)
		.filter((name) => name.endsWith(".json"))
		.map((name) => parseBashRecord(readFileSync(join(t.runtime.layout.bash, name), "utf8")).unwrap())
		.sort((a, b) => a.id - b.id);

export const ended = (model: ReturnType<typeof scriptedModel>, id: number): string[] => model.heard.filter((heard) => heard.startsWith(`bash ${id} ended:`));
