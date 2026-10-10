import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { type Action, parseReply } from "../src/controls.ts";
import { buildRequest, SONNET_5_5 } from "../src/model.ts";
import { loadPrompts, recentLines } from "../src/prompt.ts";
import { episodeView } from "../src/view.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const prompts = loadPrompts();

type Golden = {
	requests: { objective: string; png_base64: string; memory: { control: string; amount: number | null; reason: string }[]; body: unknown }[];
	replies: { text: string; control: string; amount: number | null; reason: string }[];
};
/** Frozen. It records what the v0.1 Python agent (`agent/sonnet.py` at tag `v0.1`) built and parsed. */
const golden = JSON.parse(readFileSync(join(FIXTURES, "python-golden.json"), "utf8")) as Golden;

const png = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });

/** The transcript the durable loop would hold after these steps. */
function transcript(objective: string, frame: string, memory: Golden["requests"][number]["memory"]): Message[] {
	const steps = memory.flatMap((m, i): Message[] => [
		{ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "act", arguments: {} }], api: "x", provider: "x", model: "x", usage: {} as never, stopReason: "toolUse", timestamp: i },
		{
			role: "toolResult",
			toolCallId: `c${i}`,
			toolName: "act",
			content: [{ type: "text", text: "Executed." }, png("older")],
			details: { kind: "step", step: i + 1, atMs: 0, ...m, frameId: i, frameAgeMs: 0, latencyMs: 0, dropped: false, error: null, nextFrameId: i + 1 },
			isError: false,
			timestamp: i,
		},
	]);
	const last = steps.at(-1);
	if (last?.role === "toolResult") last.content = [{ type: "text", text: "Executed." }, png(frame)];
	return [{ role: "user", content: [{ type: "text", text: objective }, png(frame)], timestamp: 0 }, ...steps];
}

describe("the request matches the one v0.1's agent/sonnet.py built", () => {
	test("the same body for the same prompt files, objective, frame and last steps", () => {
		expect(golden.requests.length).toBeGreaterThan(4);
		for (const case_ of golden.requests) {
			const view = episodeView(transcript(case_.objective, case_.png_base64, case_.memory));
			expect(buildRequest(SONNET_5_5, prompts, view)).toEqual(case_.body as never);
		}
	});

	test("the memory block has the Python line format", () => {
		const memory: Action[] = [
			{ control: "stop", amount: null, reason: "look" },
			{ control: "forward", amount: 500, reason: "go" },
		];
		expect(recentLines(memory)).toBe("1. stop  - look\n2. forward 500 - go");
	});
});

describe("a reply is parsed as parse_action in v0.1's agent/sonnet.py was", () => {
	test("every recorded reply gives the same control, amount and reason", () => {
		expect(golden.replies.length).toBeGreaterThan(20);
		for (const row of golden.replies) {
			const reply = parseReply(row.text);
			const got: { control: string; amount: number | null; reason: string } = reply.kind === "done" ? { control: "done", amount: null, reason: reply.reason } : reply.action;
			expect({ text: row.text, ...got }).toEqual({ text: row.text, control: row.control, amount: row.amount, reason: row.reason });
		}
	});
});
