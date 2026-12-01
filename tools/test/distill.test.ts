import { expect, test } from "bun:test";
import { compactionFor } from "../../sandbox/src/compaction.ts";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { missingContext } from "../src/distill/flags.ts";
import { assistantMessage, historyMessage, opening } from "../src/distill/protocol.ts";
import { cutFor, replay } from "../src/distill/replay.ts";
import { tailStart } from "../src/distill/select.ts";

const assistant = (content: AssistantMessage["content"], timestamp = 0): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "claude-sonnet-5-5",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "toolUse",
	timestamp,
});

const call = (id: string, command: string): AssistantMessage["content"][number] => ({ type: "toolCall", id, name: "bash", arguments: { command } });

test("a turn reaches Inkling as the proxy builds it: words joined, thinking only in a thinking target, the schema as pi-ai sends it", () => {
	const message = assistant([{ type: "thinking", thinking: " plan " }, { type: "text", text: "a" }, { type: "text", text: "b" }, call("t1", "ls")]);

	expect(historyMessage(message)).toEqual([{ role: "assistant", content: "ab", tool_calls: [{ type: "function", id: "t1", function: { name: "bash", arguments: '{"command":"ls"}' } }] }]);
	expect(assistantMessage(message, true)[0]?.content).toEqual([
		{ type: "thinking", thinking: "plan" },
		{ type: "text", text: "ab" },
	]);
	expect(historyMessage({ role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "image", data: "", mimeType: "image/png" }], isError: false, timestamp: 0 })).toBeUndefined();
	expect(opening("S", [{ name: "bash", description: "d", parameters: { properties: {} } }])[1]).toEqual({
		role: "tool_declare",
		content: JSON.stringify([{ type: "function", function: { name: "bash", description: "d", parameters: { type: "object", properties: {}, required: [] } } }]),
	});
});

test("a replay compacts past the background start, keeps the newest turns, and summarizes only what came before its cut", async () => {
	const messages: Message[] = Array.from({ length: 40 }, (_, index): Message =>
		index % 2 === 0
			? assistant([call(`c${index}`, "ls")], index)
			: { role: "toolResult", toolCallId: `c${index - 1}`, toolName: "bash", content: [{ type: "text", text: "x" }], isError: false, timestamp: index },
	);

	const counts = messages.map(() => 2000);
	const policy = compactionFor(65_536);
	const asked: number[] = [];

	const { windows, compactions } = await replay({
		messages,
		counts,
		openingTokens: 1000,
		window: 65_536,
		policy,
		delay: () => 0,
		summarize: async (summarized, at) => {
			asked.push(at);

			return { text: `summary of ${summarized.length}`, tokens: 500 };
		},
	});

	const first = compactions[0];

	expect(first?.cut).toBe(cutFor(messages, counts, 0, first?.at ?? 0, policy.keepRecentTokens));
	expect((first?.cut ?? 0) < (first?.at ?? 0)).toBe(true);
	expect(first?.summarized.length).toBe(first?.cut);
	expect(asked).toEqual(compactions.map((compaction) => compaction.at));
	expect(windows.every((window) => "start" in window && window.tokens <= 65_536 - policy.reserveTokens)).toBe(true);
});

test("a run's useful part ends at the third death within two minutes, or half a minute after its last game action when two minutes of turns follow it", () => {
	const turns = [0, 400_000].map((start) => ({ start, playedMs: start }));

	expect(tailStart({ turns, deaths: [10_000, 50_000, 100_000], actions: [399_000] })).toEqual({ at: 100_000, why: "death-spiral" });
	expect(tailStart({ turns, deaths: [10_000, 200_000], actions: [100_000] })).toEqual({ at: 130_000, why: "stall" });
	expect(tailStart({ turns, deaths: [], actions: [390_000] })).toBeUndefined();
});

test("a turn is flagged for a name its real context held but its window lacks, not for one it makes or one it never saw", () => {
	const target = assistant([
		{ type: "text", text: "rerun dig.ts with bot.gather and bot.mine, fix NoTarget" },
		{ type: "toolCall", id: "w", name: "write", arguments: { path: "/work/code/new.ts", content: "type Plan = 1; core.look" } },
	]);

	expect(missingContext(target, "dig.ts", "dig.ts bot.gather NoTarget core.look new.ts Plan").toSorted()).toEqual(["NoTarget", "bot.gather", "core.look"]);
});
