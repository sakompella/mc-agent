import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SUMMARY_MARK } from "../src/compaction.ts";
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
