import { expect, test } from "bun:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { StateDump } from "../../mcsdk/src/public.ts";
import { openStateDumps } from "../src/main-loop/state-dumps.ts";

// SAFETY: ids are numbers at run time; pi-durable's brands on them are erased.
const conversation = 1 as ConversationId;

test("with the state dump on, a client that did not answer is told as such each time, and not as an unchanged state", async () => {
	let answer: StateDump | null = { state: { chat: [] }, text: "screen game" };
	const states = openStateDumps({ state: async () => answer }, { read: () => undefined }, true, { playedMs: () => 60_000, leftMs: () => 540_000 });

	const first = await states.withState("result", conversation);
	const unchanged = await states.withState("result", conversation);

	answer = null;
	const frozen = [await states.withState("result", conversation), await states.withState("result", conversation)];

	expect(first).not.toBe("result");
	expect(unchanged).toBe("result");
	expect(frozen.every((text) => text !== "result" && !text.includes("screen game"))).toBe(true);
});

test("with the state dump off, nothing of the state is read or told", async () => {
	let reads = 0;
	const states = openStateDumps({ state: async () => (reads++, null) }, { read: () => undefined }, false, { playedMs: () => 0, leftMs: () => 0 });

	expect([await states.withState("result", conversation), states.stated("result", null, conversation)]).toEqual(["result", "result"]);
	expect(reads).toBe(0);
});
