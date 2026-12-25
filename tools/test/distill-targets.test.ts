import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AssistantMessage, Message } from "../../sandbox/src/records.ts";
import { timed } from "../../sandbox/src/main-loop/event-text.ts";
import { stopNudge } from "../../sandbox/src/main-loop/prompts.ts";
import { checkCompletion } from "../src/distill/completion.ts";
import { tailStart } from "../src/distill/select.ts";
import type { Play } from "../src/distill/session.ts";
import { chatsOnly, idles } from "../src/distill/targets.ts";

const assistant = (content: AssistantMessage["content"], timestamp: number): AssistantMessage => ({
	role: "assistant",
	content,
	api: "anthropic-messages",
	provider: "claude",
	model: "claude-sonnet-5-5",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	stopReason: "stop",
	timestamp,
});

const text = (words: string, timestamp: number): AssistantMessage => assistant([{ type: "text", text: words }], timestamp);

const bash = (command: string, timestamp: number): AssistantMessage => assistant([{ type: "toolCall", id: `c${timestamp}`, name: "bash", arguments: { command } }], timestamp);

const user = (words: string, timestamp: number): Message => ({ role: "user", content: [{ type: "text", text: timed(new Date(timestamp).toISOString(), timestamp, words) }], timestamp });

const nudge = (timestamp: number): Message => user(stopNudge(240_000, ["Holding now: nothing."]), timestamp);

const play = (busy?: Play["busy"]): Play => (busy === undefined ? { turns: [], deaths: [], actions: [] } : { turns: [], deaths: [], actions: [], busy });

test("a text-only turn that answers a stop nudge or is followed by one gave up; one that yields to a running bash command or heartbeat did not", () => {
	const messages: Message[] = [
		bash("bun run code/chop.ts &", 1000),
		{ role: "toolResult", toolCallId: "c1000", toolName: "bash", content: [{ type: "text", text: "bash 1 running" }], isError: false, timestamp: 1100 },
		text("Chopping runs in the background; I will wait for it.", 2000),
		user("bash 1 ended: ran 30.0 s, exit code 0.", 31_000),
		text("I'm stopping: there is nothing I can still do.", 32_000),
		nudge(33_000),
		text("I'm done.", 34_000),
		nudge(35_000),
		bash("bun run code/chop.ts", 36_000),
	];

	const running = play([
		[1100, 31_000],
		[40_000, 60_000],
	]);

	expect(messages.map((_, at) => idles(messages, running, at))).toEqual([false, false, false, false, true, false, true, false, false]);
	const quiet = [text("Waiting for the heartbeat.", 50_000), user("Heartbeat h1: check the furnace", 60_000)];
	expect(idles(quiet, running, 0)).toBe(false);
	expect(idles(quiet, play([[0, 10_000]]), 0)).toBe(true);
	expect(idles(quiet, play(), 0)).toBe(false);
});

test("a turn that only says something in chat is chatter when its objective asks for no chat, and work when it acts or the objective asks to answer", () => {
	const status = bash(`bun -e 'import {mcsdk} from "mcsdk"; await mcsdk.core.takeControl(); await mcsdk.core.say("Rowan: chopping logs, then pickaxe")'`, 0);
	const working = bash(`bun -e 'await core.say("Rowan: mining"); await bot.mine({ block: "stone" })'`, 0);

	expect(chatsOnly(status, "Make an iron sword.")).toBe(true);
	expect(chatsOnly(working, "Make an iron sword.")).toBe(false);
	expect(chatsOnly(status, "Answer the player's question.")).toBe(false);
	expect(chatsOnly(text("Rowan: chopping logs", 0), "Make an iron sword.")).toBe(false);

	for (const run of ["bun run code/chop.ts", "bun /library/skills/chop.ts 4", "timeout 60 bun run --smol ./code/chop.ts &"])
		expect(chatsOnly(bash(`${run} && bun -e 'await core.say("Rowan: chopped")'`, 0), "Make an iron sword.")).toBe(false);
});

test("a turn that writes the program it runs is judged by the calls the program shows", () => {
	const program = (call: string, head = 'import { mcsdk } from "mcsdk";') => `${head}\nawait mcsdk.core.say("Rowan: chopping");\n${call}`;
	const heredoc = (source: string, run = "bun run code/say.ts") => bash(`cat > code/say.ts <<'EOF'\n${source}\nEOF\n${run}`, 0);

	const written = (source: string) =>
		assistant(
			[
				{ type: "toolCall", id: "w", name: "write", arguments: { path: "/work/code/say.ts", content: source } },
				{ type: "toolCall", id: "b", name: "bash", arguments: { command: "cd code && bun say.ts" } },
			],
			0,
		);

	const chatter = (turn: AssistantMessage) => chatsOnly(turn, "Make an iron sword.");

	expect([heredoc(program("")), written(program(""))].map(chatter)).toEqual([true, true]);
	expect([heredoc(program("await mcsdk.bot.walk({ forward: 1 });")), written(program("await mcsdk.bot.walk({ forward: 1 });"))].map(chatter)).toEqual([false, false]);
	expect(chatter(heredoc(program("await chop();", 'import { chop } from "./chop.ts";')))).toBe(false);
	expect(chatter(heredoc(program(""), "bun run code/say.ts && bun run code/chop.ts"))).toBe(false);
	expect(chatter(heredoc(program("await mcsdk.core.gui.click({ target: { slot: 1 }, screen: 3 });")))).toBe(false);
	expect(chatter(heredoc(program("await mcsdk.reflex.run(dodge);")))).toBe(false);
	expect(chatter(heredoc(program(""), "bun run /library/skills/say.ts"))).toBe(false);
	expect(chatter(heredoc(program(""), "bun run /work/code/say.ts"))).toBe(true);
	expect(chatter(bash(`cat >> code/chop.ts <<'EOF'\n${program("")}\nEOF\nbun run code/chop.ts`, 0))).toBe(false);
});

test("a team player's useful part ends half a minute after its last productive game action, chat not counting; a player alone keeps the stall rule", () => {
	const turns = [0, 100_000, 200_000, 300_000].map((start) => ({ start, playedMs: start }));
	const chatting: Play = { turns, deaths: [], actions: [50_000, 100_000, 290_000], productive: [50_000, 100_000] };

	expect(tailStart(chatting, true)).toEqual({ at: 130_000, why: "team-tail" });
	expect(tailStart(chatting)).toBeUndefined();
	expect(tailStart({ ...chatting, productive: [] }, true)).toEqual({ at: 0, why: "team-tail" });
	expect(tailStart({ ...chatting, productive: [290_000] }, true)).toBeUndefined();
	expect(tailStart({ ...chatting, deaths: [10_000, 20_000, 30_000] }, true)).toEqual({ at: 30_000, why: "death-spiral" });
});

const telemetry = (lines: readonly object[], check: (dir: string) => void): void => {
	const dir = mkdtempSync(join(tmpdir(), "distill-telemetry-"));

	try {
		writeFileSync(join(dir, "server.jsonl"), lines.map((line) => JSON.stringify({ tick: 0, ...line })).join("\n"));
		check(dir);
	} finally {
		rmSync(dir, { recursive: true });
	}
};

test("a bench answer counts when the player's first chat line or whisper after the question says only the right number", () => {
	const asked = { ms: 1, player: "tb_helper", type: "chat", message: "how many cows are in the pen?" };
	const whisper = (command: string, ms: number) => ({ ms, player: "lamo", type: "command", command });
	const run = (serverDir: string) => ({ serverDir, player: "lamo", objective: "Answer the player's question.", answer: 3 });

	telemetry([asked, whisper("/msg tb_helper There are 3 cows in the pen.", 2), whisper("/msg tb_helper 4", 3)], (dir) => expect(checkCompletion(run(dir))).toEqual({ check: "answer", done: true }));
	telemetry([asked, whisper("/msg tb_helper I see 1 cow so far", 2), whisper("/msg tb_helper Final: 3 cows.", 3)], (dir) => expect(checkCompletion(run(dir))?.done).toBe(false));
	telemetry([whisper("/msg tb_helper 3", 0), asked], (dir) => expect(checkCompletion(run(dir))?.done).toBe(false));
});

test("a dig-and-pillar run passes on telemetry only by getting the depth down, then back up by placing blocks, before dying, and naming its favourite after", () => {
	const objective = "Dig straight down 5 blocks, then climb back out by pillaring up with the dirt you dug. At the end, say in chat which block is your favourite and why.";
	const tick = (ms: number, y: number) => ({ ms, player: "lamo", type: "tick", y });
	const placed = (ms: number) => ({ ms, player: "lamo", type: "block_place", block: "DIRT" });
	const favourite = (ms: number) => ({ ms, player: "lamo", type: "chat", message: "My favourite block is dirt." });
	const run = (serverDir: string) => ({ serverDir, player: "lamo", objective, answer: undefined });
	const down = [tick(0, 116), tick(10, 113), tick(20, 111)];

	telemetry([...down, placed(30), tick(40, 116), favourite(50)], (dir) => expect(checkCompletion(run(dir))).toEqual({ check: "dig-pillar", done: true }));
	telemetry([...down, tick(40, 116), favourite(50)], (dir) => expect(checkCompletion(run(dir))?.done).toBe(false));
	telemetry([favourite(5), ...down, placed(30), tick(40, 116)], (dir) => expect(checkCompletion(run(dir))?.done).toBe(false));
	telemetry([...down, { ms: 25, player: "lamo", type: "death" }, placed(30), tick(40, 116), favourite(50)], (dir) => expect(checkCompletion(run(dir))?.done).toBe(false));
	telemetry([tick(0, 116)], (dir) => expect(checkCompletion({ serverDir: dir, player: "lamo", objective: "Make a crafting table.", answer: undefined })).toBeUndefined());
});
