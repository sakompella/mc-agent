import { type AssistantMessage, type Message, fauxAssistantMessage, fauxText, fauxToolCall, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import type { Clock } from "../clock.ts";
import { observationId, text } from "../ids.ts";
import type { GuiScript, MovementScript } from "../policy/scripted.ts";
import { type ChoiceIntents, type InstinctResult, MOVEMENT_CHOICES, proposalOf, type ReadFrame } from "../policy/policy.ts";
import { decodeFrame, type Rendered } from "./render.ts";

/** What the scripted agent knows: only what the model would be shown. It reads the newest picture out of the transcript and the event text. */
type Seen = { text: string; view: Rendered | null };

const lastUser = (context: TranscriptContext): Seen => {
	const message = [...context.messages].reverse().find((m) => m.role === "user");

	if (message === undefined) return { text: "", view: null };

	if (!Array.isArray(message.content)) return { text: message.content, view: null };
	const body = message.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
	const image = message.content.find((b) => b.type === "image");

	return { text: body, view: image === undefined ? null : decodeFrame(new Uint8Array(Buffer.from(image.data, "base64"))) };
};

/** The text of every event the model has not answered yet. Several can arrive between two answers, in an order the timing sets. */
const unanswered = (context: TranscriptContext): string[] => {
	const bodies: string[] = [];

	for (const message of [...context.messages].reverse()) {
		if (message.role === "assistant") break;

		if (message.role === "user") bodies.push(Array.isArray(message.content) ? message.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : message.content);
	}

	return bodies.reverse();
};

export type AgentScriptOptions = {
	clock: Clock;
	/** How long the main model "thinks" before each answer. */
	latencyMs?: (call: number) => number;
	/** The agent presses the inventory key every this many finished chops. 0 never. */
	inventoryEvery?: number;
	/** Messages with this word in them are read but never answered. */
	ignoreMessagesWith?: string;
};

export type AgentScript = { calls: number; /** When true the agent only answers messages and ignores everything else, so a test can hold it idle. */ passive: boolean; seen: Seen[]; /** Every request the model was sent, in order. */ requests: (readonly Message[])[]; install(faux: FauxProviderHandle): void };

const MOVE_WORDS = /game has started|Your action finished|ended|handed back|stopped|restarted|lost sight|You died|screen is back|keeps failing|not a movement|Nothing in the picture/i;

/**
 * A scripted main model for the simulator. It chops trees in jobs of two logs, keeps notes, claims each finished job, follows a player when
 * asked and lets go when told, and reads every event the way the real one would: from text and the picture. It is a fake model, so it
 * decides from the event text with patterns; the path it exercises is the real one.
 */
export function scriptedAgent(options: AgentScriptOptions): AgentScript {
	let calls = 0;
	let chopped = 0;
	let jobs = 0;
	let goal = 2;
	let following = false;
	let passive = false;
	const seen: Seen[] = [];
	const requests: (readonly Message[])[] = [];

	const answer = async (context: TranscriptContext, signal: AbortSignal | undefined): Promise<AssistantMessage> => {
		const call = calls++;
		await Promise.race([options.clock.sleep(options.latencyMs?.(call) ?? 2400), new Promise<void>((resolve) => (signal === undefined ? undefined : signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })))]);

		if (signal?.aborted === true) return fauxAssistantMessage("", { stopReason: "aborted" });
		const event = lastUser(context);
		seen.push(event);
		requests.push([...context.messages]);
		const last = context.messages.at(-1);

		if (last?.role === "toolResult") return fauxAssistantMessage(fauxText("Okay."));
		const { text: body, view } = event;
		const fresh = unanswered(context);
		const died = fresh.some((b) => /You died/.test(b));
		const tools: ReturnType<typeof fauxToolCall>[] = [];
		const move = (instruction: string, seconds = 20) => tools.push(fauxToolCall("move", { instruction, seconds }));
		const note = (value: string) => tools.push(fauxToolCall("notes", { text: value }));
		const message = fresh.map((b) => /^\S+ wrote in chat: "([^"]*)"/.exec(b)).find((m) => m !== null) ?? null;

		if (message !== null) {
			const said = message[1] ?? "";

			if (options.ignoreMessagesWith !== undefined && said.includes(options.ignoreMessagesWith)) return fauxAssistantMessage(fauxText("I will keep that in mind."));

			if (/stop following|that's enough/i.test(said)) {
				following = false;
				tools.push(fauxToolCall("say", { text: "Thanks. Back to my wood.", claim: true }));
				move("walk to the next tree ahead");
			} else if (/follow/i.test(said)) {
				following = true;
				tools.push(fauxToolCall("say", { text: "On my way." }));
				note(`Following the other player because they asked. Wood job paused at ${chopped} chopped.`);
				move("stay close to the other player you can see", 90);
			} else {
				tools.push(fauxToolCall("say", { text: "Noted, I will keep that in mind." }));
				note(`A player said: ${said}. Keep it in mind. Chopping wood meanwhile (${chopped} so far).`);
			}

			return fauxAssistantMessage(tools.length > 0 ? [fauxText("Reading the message."), ...tools] : fauxText("ok"), { stopReason: "toolUse" });
		}

		if (passive) return fauxAssistantMessage(fauxText("I am resting."));
		const held = /^You claimed: "([^"]*)"/.exec(body);

		if (held !== null) return fauxAssistantMessage([fauxText("Still true."), fauxToolCall("say", { text: held[1] ?? "", claim: true })], { stopReason: "toolUse" });

		if (view !== null && view.target === "tree" && view.near && view.screen === "game" && !following) {
			if (view.wood >= goal) {
				jobs += 1;
				goal = view.wood + 2;
				tools.push(fauxToolCall("say", { text: `I gathered enough wood, ${view.wood} logs.`, claim: true }));
				note(`Job ${jobs} done with ${view.wood} logs. Next: ${goal} logs. Not following anyone.`);

				if (options.inventoryEvery !== undefined && options.inventoryEvery > 0 && jobs % options.inventoryEvery === 0) tools.push(fauxToolCall("press", { key: "inventory" }));
				else move("walk to the next tree ahead");
			} else {
				chopped += 1;
				tools.push(fauxToolCall("interact", { button: "attack", ms: 2000, why: "chop the tree in front of me" }));
			}

			return fauxAssistantMessage([fauxText("Chopping."), ...tools], { stopReason: "toolUse" });
		}

		if (died) {
			goal = 2;
			note(`I died. My belongings and place are uncertain. Job ${jobs} was in progress. Goal ${goal} logs.`);
			move("look around, then walk to the nearest tree");

			return fauxAssistantMessage([fauxText("I died. Checking my surroundings."), ...tools], { stopReason: "toolUse" });
		}

		if (MOVE_WORDS.test(body) && !following) {
			move("walk to the tree ahead");

			return fauxAssistantMessage([fauxText("Walking."), ...tools], { stopReason: "toolUse" });
		}

		return fauxAssistantMessage(fauxText("Nothing to do right now."));
	};

	return {
		get calls() {
			return calls;
		},
		get passive() {
			return passive;
		},
		set passive(value: boolean) {
			passive = value;
		},
		seen,
		requests,
		install(faux) {
			const next = async (context: TranscriptContext, requestOptions: { signal?: AbortSignal } | undefined): Promise<AssistantMessage> => {
				faux.appendResponses([next]);

				return answer(context, requestOptions?.signal);
			};

			faux.setResponses([next]);
		},
	};
}

/** The movement controller of the hour, or instinct with `DRIVE_CHOICES`: walk toward what is ahead, stop near the other player, hand back near a tree. */
export function hourMovementScript(readFrame: ReadFrame, choices: ChoiceIntents = MOVEMENT_CHOICES): MovementScript<InstinctResult> {
	return (packet) => {
		const view = decodeFrame(readFrame(packet.image));
		const handBack = (why: string): ReturnType<MovementScript<InstinctResult>> => ({ kind: "hand-back", reason: "unsure", why: text(why, 120), usage: null });

		if (view === null) return handBack("the picture is unreadable");

		if (view.target === "tree" && view.near) return handBack("a tree is right in front of me");
		const choice = view.target === "owner" && view.near ? "stop" : "forward-medium";

		return { kind: "act", proposal: proposalOf(choice, choices[choice]), confidence: 0.9, usage: null };
	};
}

/** The GUI controller of the hour: click once in an inventory, close it, then say it is done. */
export const hourGuiScript: GuiScript = (packet) => {
	if (!packet.screenText.startsWith("Screen: inventory")) return { kind: "done", ok: true, outcome: text("the screen is the game again; I looked through the inventory and closed it", 200), usage: null };

	if (packet.recent.length === 0) return { kind: "act", proposal: { intent: { kind: "ui-click", at: { x: 0.5, y: 0.5 }, button: "left", modifier: "none", screenEvidence: observationId("x") }, stopWhen: [], reason: text("look at the first slot", 60) }, usage: null };

	return { kind: "act", proposal: { intent: { kind: "tap", key: "close_screen" }, stopWhen: [], reason: text("close the inventory", 60) }, usage: null };
};
