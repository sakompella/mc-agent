import { expect, test } from "bun:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { carriedTranscript } from "../src/carry.ts";

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

// SAFETY: carriedTranscript reads only whether the head is there.
const head = {} as EntryRecord;

test("a carried conversation keeps its compaction summary whole and the newest messages that fit, saying how many older ones it left out", () => {
	const summary = user(`## Objective\n${"s".repeat(500)}`);
	const messages = Array.from({ length: 10 }, (_, index) => [user(`message ${index} ${"m".repeat(90)}`)]);

	const carried = carriedTranscript({ head, contributions: [[summary], ...messages] }, 350);

	expect(carried.startsWith(`[User]: ## Objective\n${"s".repeat(500)}`)).toBe(true);
	expect(carried).toContain("[7 older messages left out]");
	expect(carried).toContain("message 7");
	expect(carried).toContain("message 9");
	expect(carried).not.toContain("message 6");
});

test("a conversation that was never compacted carries from its first message", () => {
	expect(carriedTranscript({ head: undefined, contributions: [[user("first")], [user("second")]] })).toBe("[User]: first\n\n[User]: second");
});
