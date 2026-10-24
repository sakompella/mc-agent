import { afterEach, describe, expect, test } from "bun:test";
import type { JsonValue } from "@earendil-works/chord";
import { type AssistantMessage, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_MARK } from "../src/compaction.ts";
import { commandId } from "../../sandbox/src/bridge/ids.ts";
import { objectiveOpening } from "../src/live/episode.ts";
import { Harness } from "../src/sim/harness.ts";
import { readStanding } from "../src/standing.ts";
import { anthropicBody, captureMainRequests, type MainRequest } from "./request-bodies.ts";

type Block = { type: string; text?: string; name?: string; input?: JsonValue; content?: JsonValue };

/** What the Anthropic adapter sends for one request of the main model. */
type Body = { system: { text: string }[]; tools: { name: string; description: string; input_schema: { properties: Record<string, { type: string }> } }[]; messages: { role: string; content: Block[] }[] };

const STANDING_FILE = join(import.meta.dir, "..", "prompts", "agent.md");

const SMALL = { contextWindow: 12_000, softFraction: 0.5, reserveTokens: 1200, keepRecentTokens: 900, backgroundTokens: 0, minIntervalMs: 15_000, keepImages: 2 };

const open: Harness[] = [];

const toolUse = (name: string, args: Record<string, string>): AssistantMessage => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

/** Replaces the scripted model: the next calls get these answers, and after them the model has nothing to do. */
function script(h: Harness, answers: AssistantMessage[]): void {
	const idle = async (): Promise<AssistantMessage> => {
		h.faux.appendResponses([idle]);

		return fauxAssistantMessage(fauxText("Nothing to do."));
	};

	h.faux.setResponses([...answers, idle]);
}

/** A session on the scripted model, or, with `answers`, on a model that gives those answers first and then nothing. */
const make = async (options: Parameters<typeof Harness.create>[0] = {}, answers?: AssistantMessage[]) => {
	const h = await Harness.create(options);
	open.push(h);
	const calls = captureMainRequests(h);

	if (answers !== undefined) script(h, answers);
	await h.start();

	return { h, calls };
};

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const bodiesOf = (calls: readonly MainRequest[]): Promise<Body[]> => Promise.all(calls.map(async (call) => JSON.parse(await anthropicBody(call.context, call.options)).main));

/** The system text of a request, without the tags pi-durable puts around the instructions. */
const systemOf = (body: Body): string => {
	const joined = body.system.map((block) => block.text).join("");
	const inner = /^<instructions>\n([\s\S]*)\n<\/instructions>$/.exec(joined);

	return inner?.[1] ?? joined;
};

describe("the standing file", () => {
	test("search guidance is opt-in and reaches the mind before and after compaction", async () => {
		const baseline = readFileSync(STANDING_FILE, "utf8").trimEnd();
		expect(readStanding()).toBe(baseline);
		expect(readStanding(false)).toBe(baseline);
		const guided = readStanding(true);
		expect(guided).toStartWith(`${baseline}\n\n`);
		expect(guided.length).toBeGreaterThan(baseline.length);
		const { h, calls } = await make({ compaction: SMALL, searchGuidance: true });
		await h.run(20_000);
		await h.drive(h.runtime.compactNow("check search guidance in the next context"));
		await h.run(20_000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		const bodies = await bodiesOf(calls);
		expect(bodies.some((body) => body.messages[0]?.content.some((block) => block.text?.includes(SUMMARY_MARK)))).toBe(true);

		for (const body of bodies) expect(systemOf(body)).toBe(guided);
	});

	test("every request of a session is sent with the standing file as its system text, before and after a compaction", async () => {
		const { h, calls } = await make({ compaction: SMALL, reduce: { reminderEvery: 4 } });
		await h.run(20_000);
		await h.drive(h.runtime.compactNow("a compaction to see the next request"));
		await h.run(20_000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		const bodies = await bodiesOf(calls);
		const standing = readFileSync(STANDING_FILE, "utf8").trimEnd();
		const compacted = bodies.findIndex((body) => body.messages[0]?.content.some((block) => block.text?.includes(SUMMARY_MARK)));
		expect(compacted).toBeGreaterThan(0);
		expect(bodies.length).toBeGreaterThan(compacted + 1);

		for (const body of bodies) expect(systemOf(body)).toBe(standing);
		expect(standing.split(/\s+/).length).toBeLessThan(120);
	});
});

/** The text of every block of a message, in order; a picture shows as `[picture]`. */
const blocksOf = (message: Body["messages"][number]): string[] => message.content.map((block) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`));

const userMessagesWith = (body: Body, needle: string): number => body.messages.filter((m) => m.role === "user" && blocksOf(m).some((b) => b.includes(needle))).length;

describe("the opening message", () => {
	test("with no opening message the first user message holds only the game-started text, the screen text and the picture", async () => {
		const { h, calls } = await make();
		await h.run(3000);
		const [first] = await bodiesOf(calls);
		expect(first?.messages).toHaveLength(1);
		const [message] = first?.messages ?? [];
		expect(message?.role).toBe("user");
		const [notice, ...rest] = blocksOf(message!);
		expect(rest).toEqual(["[image]"]);
		expect(notice).toStartWith("The game has started. You are lamo.");
		expect(notice?.split("\n").at(-2)).toStartWith("Screen: game");
	});

	test("an opening message starts the first user message word for word, and is not sent again after a restart from the journal", async () => {
		const opening = "Find something worth building.\nTake your time:  there is no hurry.";
		const { h, calls } = await make({ file: join(mkdtempSync(join(tmpdir(), "standing-")), "agent.sqlite"), opening });
		await h.run(8000);
		await h.crash();
		await h.restart();
		await h.run(8000);
		const bodies = await bodiesOf(calls);
		const [firstMessage] = bodies[0]?.messages ?? [];
		expect(blocksOf(firstMessage!)[0]).toStartWith(`${opening}\n\nThe game has started.`);
		const last = bodies.at(-1)!;
		expect(last.messages.length).toBeGreaterThan(2);
		expect(userMessagesWith(last, opening)).toBe(1);
		expect(JSON.stringify(last.messages.at(-1))).not.toContain("Find something");
		expect(h.runtime.state.bootCount).toBe(2);
		expect(h.runtime.notices.some((n) => n.notice.text.startsWith("You were restarted"))).toBe(true);
	});

	test("after a compaction the opening message is not sent again, and recall finds it", async () => {
		const opening = "Find a flat place near the river and put up a hut.";
		const { h, calls } = await make({ compaction: SMALL, opening });
		await h.run(3000);

		for (let i = 0; i < 12; i++) {
			await h.player(`message ${i}: a few words about the plan for the evening, the river and the wooden hut near it`);
			await h.run(1500);
		}

		await h.drive(h.runtime.compactNow("a compaction to push the opening message out"));
		await h.run(4000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		script(h, [toolUse("recall", { query: "opening message" })]);
		await h.player("what was I first asked to do?");
		await h.run(6000);
		const bodies = await bodiesOf(calls);
		const compacted = bodies.findIndex((body) => textsOf(body)[0]?.includes(SUMMARY_MARK));
		expect(compacted).toBeGreaterThan(0);
		const recalled = bodies.findIndex((body) => toolResultsOf(body).some((result) => result.includes("the opening message:")));
		expect(recalled).toBeGreaterThan(compacted);

		for (const body of bodies.slice(compacted, recalled)) expect(JSON.stringify(body.messages)).not.toContain(opening);

		expect(toolResultsOf(bodies[recalled]!).join("\n")).toContain(`the opening message: ${opening}`);
	});

	test("an objective for a live check becomes an opening message that asks for a claim", () => {
		expect(objectiveOpening("walk to the oak tree")).toBe("walk to the oak tree. When you have done it, say so with say and set claim.");
	});
});

const toolResultsOf = (body: Body): string[] => body.messages.flatMap((m) => m.content.flatMap((block) => (block.type === "tool_result" ? [JSON.stringify(block.content)] : [])));

/** A string as it appears inside the JSON of a tool result. */
const escaped = (value: string): string => JSON.stringify(value).slice(1, -1);

const textsOf = (body: Body): string[] => body.messages.flatMap((m) => (m.role === "user" ? [m.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n")] : []));

describe("messages from players", () => {
	test("a message the model ignores reaches it in exactly one user message, its own notice, and is never in a reminder or a summary", async () => {
		const said = "KEEP the red door closed, please";
		const { h, calls } = await make({ compaction: SMALL, ignoreMessagesWith: "KEEP", reduce: { reminderEvery: 4 } });
		await h.run(5000);
		await h.player(said);
		await h.run(60_000);
		await h.drive(h.runtime.compactNow("a compaction after the message"));
		await h.run(20_000);
		const bodies = await bodiesOf(calls);
		const carrying = bodies.filter((body) => userMessagesWith(body, said) > 0);
		expect(carrying.length).toBeGreaterThan(0);
		expect(h.runtime.notices.filter((n) => n.notice.text.includes(said))).toHaveLength(1);

		for (const body of bodies) {
			expect(userMessagesWith(body, said)).toBeLessThanOrEqual(1);

			for (const message of textsOf(body).filter((t) => t.includes(said))) expect(message).toStartWith(`alex wrote in chat: "${said}"`);
			expect(JSON.stringify(textsOf(body).filter((t) => t.startsWith("A reminder")))).not.toContain(said);
		}

		expect(bodies.some((body) => textsOf(body).some((t) => t.startsWith("A reminder")))).toBe(true);
		expect(bodies.some((body) => textsOf(body).some((t) => t.includes(SUMMARY_MARK)))).toBe(true);
		expect(JSON.stringify(bodies.map(textsOf))).not.toMatch(/unhandled|not handled/i);
	});

	test("after a compaction the first user message holds the standing summary with the notes in full, and recall brings back what was compacted out", async () => {
		const notes = `Plan for the evening.\n${"The river is to the east, the hut is by the river. ".repeat(110).trim()}`;
		const secret = "REMEMBER-ME the key is under the third flat stone";
		const { h, calls } = await make({ compaction: SMALL }, [toolUse("notes", { text: notes })]);
		await h.run(4000);
		expect(String(h.runtime.state.notes.text)).toBe(notes);
		expect(notes.length).toBeGreaterThan(5500);
		await h.player(secret);
		await h.run(2000);

		for (let i = 0; i < 12; i++) {
			await h.player(`message ${i}: a few words about the plan for the evening, the river and the wooden hut near it`);
			await h.run(1500);
		}

		await h.drive(h.runtime.compactNow("a compaction to push the message out"));
		await h.run(4000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		script(h, [toolUse("recall", { query: "key stone third" })]);
		await h.player("where did I say the key was?");
		await h.run(6000);
		const bodies = await bodiesOf(calls);
		const compacted = bodies.findIndex((body) => textsOf(body)[0]?.includes(SUMMARY_MARK));
		expect(compacted).toBeGreaterThan(0);
		const recalled = bodies.findIndex((body) => toolResultsOf(body).some((result) => result.includes(escaped('alex wrote in chat: "REMEMBER-ME'))));
		expect(recalled).toBeGreaterThan(compacted);

		for (const body of bodies.slice(compacted, recalled)) {
			expect(textsOf(body)[0]).toContain(`<summary>\n${SUMMARY_MARK}\nYour notes (revision 1), unchanged:\n${notes}\n`);
			expect(JSON.stringify(body.messages)).not.toContain("REMEMBER-ME");
		}

		expect(toolResultsOf(bodies[recalled]!).join("\n")).toContain(escaped('alex wrote in chat: "REMEMBER-ME the key is under the third flat stone"'));
	});

	test("the say tool has a text and a claim and nothing to reply to", async () => {
		const { h, calls } = await make();
		await h.run(2000);
		const [first] = await bodiesOf(calls);
		const say = first?.tools.find((tool) => tool.name === "say");
		expect(Object.keys(say?.input_schema.properties ?? {})).toEqual(["text", "claim"]);
		expect(say?.description).toBe("Say something in the game chat, where every player sees it. At most 256 characters. Set claim when you say you are done with something; evaluators check claims.");
	});
});

describe("the action mode in the mind's text", () => {
	const MODES = ["cruise", "careful"] as const;

	/** Every user message of the request that carries the screen text. */
	const withScreen = (body: Body): string[] => textsOf(body).filter((t) => t.includes("\nScreen: "));

	for (const actionMode of MODES) {
		test(`in ${actionMode} every message with the screen text names ${actionMode} as the action mode and never the other, from the first notice to a message after a compaction`, async () => {
			const other = MODES.find((m) => m !== actionMode);
			const { h, calls } = await make({ actionMode, compaction: SMALL, reduce: { reminderEvery: 4 } });
			await h.run(12_000);
			await h.player("How is it going?");
			await h.drive(h.runtime.compactNow("a compaction to see the summary"));
			await h.run(12_000);
			expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
			const bodies = await bodiesOf(calls);
			const last = bodies.at(-1)!;
			const carrying = withScreen(last);
			expect(carrying.length).toBeGreaterThan(2);

			for (const message of carrying) {
				expect(message).toContain(`Action mode: ${actionMode}.`);
				expect(message).not.toContain(`Action mode: ${other}`);
			}

			const summary = bodies.flatMap(textsOf).find((t) => t.includes(SUMMARY_MARK));
			expect(summary).toContain(`Action mode: ${actionMode}.`);
			expect(h.runtime.notices.filter((n) => n.notice.text.includes("\nScreen: ") && !n.notice.text.includes(`Action mode: ${actionMode}.`))).toEqual([]);
		});

		test(`in ${actionMode} no controller's request is told the action mode`, async () => {
			const { h } = await make({ actionMode, reduce: { reminderEvery: 4 } });
			await h.run(8000);
			h.world.screen = "inventory";
			await h.run(8000);
			const packets = [...h.instinct.packets, ...h.movement.packets, ...h.gui.packets];
			expect(h.instinct.packets.length + h.movement.packets.length).toBeGreaterThan(0);
			expect(h.gui.packets.length).toBeGreaterThan(0);
			expect(JSON.stringify(packets)).not.toMatch(/action mode/i);
		});
	}
});

/** Everything of a request the model can read: the system text, the tools and every block of the messages, without the pictures. */
const readable = (body: Body): string[] => [
	...body.system.map((block) => block.text),
	JSON.stringify(body.tools),
	...body.messages.flatMap((m) => m.content.map((block) => (block.type === "image" ? "" : JSON.stringify([block.text, block.name, block.input, block.content])))),
];

describe("what the model is told", () => {
	test("no request of a session with messages, reminders, a pause, a death, a restart and compactions mentions an owner, assisting or reply_to", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "standing-")), "agent.sqlite");
		const { h, calls } = await make({ file, compaction: SMALL, reduce: { reminderEvery: 4 }, opening: "Do what you like.", world: [{ at: 25_000, kind: "die" }] });
		await h.run(10_000);
		await h.player("Hello there, I am another player. Please follow me.");
		await h.run(12_000);
		await h.drive(h.runtime.send({ kind: "pause", id: commandId("pause-1") }));
		await h.run(2000);
		await h.drive(h.runtime.send({ kind: "resume", id: commandId("resume-1") }));
		await h.run(15_000);
		await h.drive(h.runtime.compactNow("a compaction in the middle"));
		await h.run(5000);
		await h.crash();
		await h.restart();
		await h.player("That's enough, stop following.");
		await h.run(20_000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		const bodies = await bodiesOf(calls);
		const everything = bodies.flatMap(readable);
		expect(everything.filter((s) => /owner|assist|reply_to/i.test(s))).toEqual([]);

		for (const needle of ["wrote in chat:", "A reminder", SUMMARY_MARK, "You were resumed after a pause.", "You were restarted.", "You died."]) {
			expect(everything.some((s) => s.includes(needle))).toBe(true);
		}
	});
});
