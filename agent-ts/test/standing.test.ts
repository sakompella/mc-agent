import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_MARK } from "../src/compaction.ts";
import { objectiveOpening } from "../src/live/episode.ts";
import { Harness } from "../src/sim/harness.ts";
import { anthropicBody, captureMainRequests, type MainRequest } from "./request-bodies.ts";

type Block = { type: string; text?: string };

/** What the Anthropic adapter sends for one request of the main model. */
type Body = { system: { text: string }[]; tools: { name: string; description: string }[]; messages: { role: string; content: Block[] }[] };

const STANDING_FILE = join(import.meta.dir, "..", "prompts", "agent.md");

const SMALL = { contextWindow: 12_000, softFraction: 0.5, reserveTokens: 1200, keepRecentTokens: 900, backgroundTokens: 0, minIntervalMs: 15_000, keepImages: 2 };

const open: Harness[] = [];

const make = async (options: Parameters<typeof Harness.create>[0] = {}) => {
	const h = await Harness.create(options);
	open.push(h);
	const calls = captureMainRequests(h);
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
		expect(notice).toStartWith("The game session has started. You are lamo.");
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
		expect(blocksOf(firstMessage!)[0]).toStartWith(`${opening}\n\nThe game session has started.`);
		const last = bodies.at(-1)!;
		expect(last.messages.length).toBeGreaterThan(2);
		expect(userMessagesWith(last, opening)).toBe(1);
		expect(JSON.stringify(last.messages.at(-1))).not.toContain("Find something");
		expect(h.runtime.state.bootCount).toBe(2);
		expect(h.runtime.notices.some((n) => n.notice.text.startsWith("You were restarted"))).toBe(true);
	});

	test("an objective for a live check becomes an opening message that asks for a claim", () => {
		expect(objectiveOpening("walk to the oak tree")).toBe("walk to the oak tree. When you have done it, say so with say and set claim.");
	});
});
