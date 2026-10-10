import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { SUMMARY_MARK } from "../src/compaction.ts";
import { Harness } from "../src/sim/harness.ts";

const SMALL = { contextWindow: 12_000, softFraction: 0.5, reserveTokens: 1200, keepRecentTokens: 900, backgroundTokens: 0, minIntervalMs: 15_000, keepImages: 2 };

const open: Harness[] = [];

const make = async (options: Parameters<typeof Harness.create>[0] = {}): Promise<Harness> => {
	const h = await Harness.create({ compaction: SMALL, leaveUnhandled: "KEEP", ...options });
	open.push(h);
	await h.start();

	return h;
};

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const summaryOf = (messages: readonly Message[]): string => messages.map((m) => JSON.stringify(m)).find((t) => t.includes(SUMMARY_MARK)) ?? "";

const pictures = (messages: readonly Message[]): number => messages.filter((m) => m.role === "user" && typeof m.content !== "string" && m.content.some((b) => b.type === "image")).length;

/** The owner chats while the agent has nothing else to do, which grows the conversation without any game activity. */
async function chat(h: Harness, count: number, from = 0, everyMs = 3000): Promise<void> {
	for (let i = from; i < from + count; i++) {
		await h.owner(`message ${i}: a few words about the plan for the evening, the river and the wooden hut near it`);
		await h.run(everyMs);
	}
}

describe("compaction follows the game", () => {
	test("when the agent is idle the conversation is compacted early and gets smaller", async () => {
		const h = await make();
		await h.run(3000);
		h.agent.passive = true;
		await h.drive(h.runtime.stopMovement());
		await h.run(6000);
		expect(h.runtime.state.control.instruction).toBeNull();
		await chat(h, 40);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
		const sizes = h.runtime.requestLog.map((r) => r.inputTokens);
		const peak = Math.max(...sizes);
		expect(sizes.some((size, i) => i > 0 && (sizes[i - 1] ?? 0) - size > 1200)).toBe(true);
		expect(peak).toBeLessThan(SMALL.contextWindow);
	});

	test("an owner message made before several compactions is still in context after each one, with the notes, word for word", async () => {
		const h = await make();
		await h.run(2000);
		h.agent.passive = true;
		await h.drive(h.runtime.stopMovement());
		await h.run(5000);
		await h.owner("KEEP the red door closed and tell me when the chest is full");
		await h.run(3000);
		let seen = 0;

		for (let round = 0; round < 12 && seen < 3; round++) {
			await chat(h, 12, round * 12);

			if (h.runtime.state.compactions > seen) {
				seen = h.runtime.state.compactions;
				await chat(h, 1, 1000 + round);
				const summary = summaryOf(h.agent.requests.at(-1) ?? []);
				expect(summary).toContain("KEEP the red door closed and tell me when the chest is full");
				const journal = await h.runtime.controller.journal();
				const compacted = journal.findLastIndex((e) => e.kind === "compaction");
				const notes = journal.slice(0, compacted).findLast((e) => e.kind === "notes");
				expect(notes?.kind === "notes" && summary.includes(JSON.stringify(notes.text).slice(1, -1))).toBe(true);
			}
		}

		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(3);
		expect(h.runtime.state.inbox.map((m) => String(m.text))).toContain("KEEP the red door closed and tell me when the chest is full");
		expect(JSON.stringify(h.agent.requests.at(-1)).includes("KEEP the red door closed and tell me when the chest is full")).toBe(true);
	});

	test("while the agent is busy there is no early compaction, and it comes once the agent is idle", async () => {
		const h = await make({ world: [{ at: 0, kind: "owner-appears" }] });
		await h.run(3000);
		h.agent.passive = true;
		await h.drive(h.runtime.setInstruction("walk toward the other player", 120, null));
		expect(h.runtime.state.control.instruction).not.toBeNull();
		await chat(h, 50, 0, 1500);
		expect(h.runtime.contextTokens).toBeGreaterThan(SMALL.contextWindow * SMALL.softFraction);
		expect(h.runtime.state.compactions).toBe(0);
		await h.drive(h.runtime.stopMovement());
		await h.run(12_000);
		expect(h.runtime.state.compactions).toBeGreaterThanOrEqual(1);
	});

	test("a compaction during a running action keeps the action, its id and its lease", async () => {
		const h = await make();
		await h.run(2000);
		h.agent.passive = true;
		await h.drive(h.runtime.stopMovement());
		await h.run(5000);
		await h.drive(h.runtime.direct({ kind: "hold-interaction", button: "use", duration: 2000, anchor: null }, "hold use"));
		const running = h.runtime.state.control.action;

		if (running === null || running.kind === "terminal") throw new Error("an action should be live");
		const { id, validUntil } = running.action;
		await h.drive(h.runtime.compactNow("a compaction while an action runs"));
		expect(h.runtime.state.compactions).toBe(1);
		const after = h.runtime.state.control.action;
		expect(after !== null && after.kind !== "terminal" && after.action.id === id && after.action.validUntil === validUntil).toBe(true);
		await h.owner("what are you doing?");
		await h.run(4000);
		const summary = summaryOf(h.agent.requests.at(-1) ?? []);
		expect(summary).toContain(id);
		expect(summary).toContain("was not interrupted by this compaction");
		const ended = (await h.runtime.controller.journal()).findLast((e) => e.kind === "action" && e.state.kind === "terminal" && e.state.id === id);
		expect(ended?.kind === "action" && ended.state.kind === "terminal" && ended.state.outcome.kind).toBe("expired");
		expect(h.sim.holds.at(-1)?.toClock ?? 0).toBeLessThanOrEqual(validUntil + 120);
	});
});

describe("pictures in the conversation", () => {
	test("a request carries at most the last few pictures, and older ones become a line of text", async () => {
		const h = await make();
		await h.run(60_000);

		for (const request of h.agent.requests) expect(pictures(request)).toBeLessThanOrEqual(SMALL.keepImages);
		expect(h.agent.requests.some((request) => JSON.stringify(request).includes("an earlier picture, no longer attached"))).toBe(true);
		expect(h.runtime.requestLog.length).toBe(h.agent.requests.length);
	});
});
