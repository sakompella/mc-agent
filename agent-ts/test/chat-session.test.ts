import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { chatEventFor, chatNotice, chatRequestId } from "../../sandbox/src/bridge/chat.ts";
import { context } from "../src/controller.ts";
import { text } from "../../sandbox/src/bridge/ids.ts";
import { journalLines } from "../src/journal.ts";
import { Harness } from "../src/sim/harness.ts";

const open: Harness[] = [];

/** A run in its own sqlite file, so a restart finds what the first process journaled. */
const make = async (options: Parameters<typeof Harness.create>[0] = {}): Promise<Harness> => {
	const h = await Harness.create({ file: join(mkdtempSync(join(tmpdir(), "agent-chat-")), "agent.sqlite"), ignoreMessagesWith: "keep", ...options });
	open.push(h);
	await h.start();
	h.agent.passive = true;

	return h;
};

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const userTexts = (messages: readonly Message[]): string[] =>
	messages.flatMap((m) => (m.role === "user" ? [Array.isArray(m.content) ? m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") : m.content] : []));

/** The chat messages in the main model's conversation as of its newest request, oldest first. */
const chatInConversation = (h: Harness): string[] => userTexts(h.agent.requests.at(-1) ?? []).filter((t) => t.includes("in chat:") || t.includes("The game's chat"));

const journalChat = async (h: Harness) => (await h.runtime.controller.journal()).flatMap((e) => (e.kind === "chat" ? [e.arrival] : []));

/** The agent cannot read the mod's chat, as when its link to the game is down; what the mod holds stays in the mod. */
const blindfold = (h: Harness): void => {
	h.sim.chatFaults.loseReadResponses = 1_000_000;
};

const unblind = (h: Harness): void => {
	h.sim.chatFaults.loseReadResponses = 0;
};

describe("chat reaches the main model", () => {
	test("each message is in the conversation once, in the order it arrived, whoever sent it, and repeated text is a repeated message", async () => {
		const h = await make();
		await h.run(3000);
		await h.player("keep going", "alex");
		await h.player("keep going", "alex");
		h.sim.chat.arrive(null, "keep it down");
		await h.player("keep right", "tb_bot");
		await h.run(15_000);
		const seen = chatInConversation(h);
		expect(seen).toHaveLength(4);
		expect(seen.map((t) => [t.includes("keep going"), t.includes("keep it down"), t.includes("keep right")])).toEqual([
			[true, false, false],
			[true, false, false],
			[false, true, false],
			[false, false, true],
		]);
		expect(seen[3]).toContain("tb_bot");
		expect((await journalChat(h)).filter((a) => !a.own)).toHaveLength(4);
		expect(h.runtime.state.chat.undelivered).toEqual([]);
		expect(h.errors).toEqual([]);
	});

	test("every sender interrupts a turn in progress alike", async () => {
		const h = await make();
		await h.run(3000);
		await h.player("keep one", "alex");
		await h.player("keep two", "tb_bot");
		h.sim.chat.arrive(null, "keep three");
		await h.run(1000);
		const notices = h.runtime.notices.filter((n) => n.notice.text.includes("keep "));
		expect(notices).toHaveLength(3);
		expect(notices.every((n) => n.notice.urgent)).toBe(true);
	});

	test("what the agent says goes to game chat once, and its own echo is journaled but reaches no model", async () => {
		const h = await make();
		await h.run(3000);
		const said = await h.drive(h.runtime.say("hello everyone", false));
		expect(said.isOk()).toBe(true);
		await h.run(2000);
		expect(h.sim.chat.sent.map((m) => m.text)).toEqual(["hello everyone"]);
		const own = (await journalChat(h)).filter((a) => a.own);
		expect(own.map((a) => String(a.text))).toEqual(["hello everyone"]);
		expect(chatInConversation(h)).toEqual([]);
		expect(h.runtime.state.chat.outbox).toEqual([]);
		expect(h.said).toEqual(["hello everyone"]);
	});

	test("the say call returns what happened: said, or not confirmed, and a failure it reports is not also a notice; the message is not sent again", async () => {
		const h = await make();
		await h.run(3000);
		const said = await h.drive(h.runtime.say("over there", false));
		expect(said.unwrap()).toStartWith("Said in game chat.");
		h.sim.chatFaults.loseSendResponses = 1;
		const failed = await h.drive(h.runtime.say("over here", false));
		expect(failed.unwrap()).toStartWith("Not confirmed sent to game chat:");
		await h.run(3000);
		expect(h.runtime.state.chat.outbox).toEqual([]);
		expect(h.sim.chat.sent).toHaveLength(2);
		expect(userTexts(h.agent.requests.at(-1) ?? []).filter((t) => t.includes("over here"))).toEqual([]);
		expect(h.said).toEqual(["over there"]);
	});
});

describe("chat across an agent restart", () => {
	test("messages that arrive while the agent is down are delivered once, in order, after it starts, and a second restart repeats none", async () => {
		const h = await make();
		await h.run(3000);
		await h.player("keep before", "alex");
		await h.crash();
		h.sim.chat.arrive("alex", "keep during one");
		h.sim.chat.arrive(null, "keep during two");
		await h.restart();
		h.agent.passive = true;
		await h.run(15_000);
		const seen = chatInConversation(h);
		expect(seen.map((t) => ["before", "during one", "during two"].filter((w) => t.includes(w)))).toEqual([["before"], ["during one"], ["during two"]]);
		await h.crash();
		await h.restart();
		h.agent.passive = true;
		await h.run(15_000);
		expect(chatInConversation(h)).toHaveLength(3);
		expect((await journalChat(h)).filter((a) => !a.own)).toHaveLength(3);
	});

	test("a message the agent journaled but died before putting into the conversation is delivered once after the restart", async () => {
		const h = await make();
		await h.run(3000);
		await h.player("keep first", "alex");
		blindfold(h);
		const arrived = h.sim.chat.arrive("alex", "keep committed but not told");
		await h.drive(h.runtime.controller.dispatchFrom((s) => chatEventFor(s.chat.cursor, arrived)));
		expect(h.runtime.state.chat.undelivered.map((a) => a.seq)).toEqual([arrived.seq]);
		await h.crash();
		unblind(h);
		await h.restart();
		h.agent.passive = true;
		await h.run(15_000);
		expect(chatInConversation(h).filter((t) => t.includes("committed but not told"))).toHaveLength(1);
		expect(h.runtime.state.chat.undelivered).toEqual([]);
		expect((await journalChat(h)).filter((a) => a.seq === arrived.seq)).toHaveLength(1);
	});

	test("one the conversation already had when the agent died, before the acknowledgement was journaled, is not put in again", async () => {
		const h = await make();
		await h.run(3000);
		blindfold(h);
		const arrived = h.sim.chat.arrive("alex", "keep told but not acknowledged");
		await h.drive(h.runtime.controller.dispatchFrom((s) => chatEventFor(s.chat.cursor, arrived)));
		await h.drive(h.runtime.controller.root.submit({ type: "input", content: [{ type: "text", text: chatNotice(arrived) }], whenBusy: "steer", requestId: chatRequestId(arrived) }, context));
		await h.crash();
		unblind(h);
		await h.restart();
		h.agent.passive = true;
		await h.run(15_000);
		expect(chatInConversation(h).filter((t) => t.includes("told but not acknowledged"))).toHaveLength(1);
		expect(h.runtime.state.chat.undelivered).toEqual([]);
	});

	test("messages said but not yet sent when the agent died are sent after the restart, in order, under the same ids", async () => {
		const h = await make();
		await h.run(3000);
		await h.drive(h.runtime.controller.dispatch({ kind: "say", text: text("saved for later", 500), claim: false }));
		const said = await h.drive(h.runtime.controller.dispatch({ kind: "say", text: text("and for after", 500), claim: false }));
		const [pending, second] = said.state.chat.outbox;
		expect(String(pending?.text)).toBe("saved for later");
		await h.crash();
		expect(h.sim.chat.sent).toEqual([]);
		await h.restart();
		h.agent.passive = true;
		await h.run(3000);
		expect(h.sim.chat.sent.map((m): unknown[] => [m.id, m.text])).toEqual([
			[pending?.id, "saved for later"],
			[second?.id, "and for after"],
		]);
		expect(h.runtime.state.chat.outbox).toEqual([]);
	});

	test("a message the game already took, whose answer the agent never saw, is not said twice after the restart", async () => {
		const h = await make();
		await h.run(3000);
		const said = await h.drive(h.runtime.controller.dispatch({ kind: "say", text: text("said once", 500), claim: false }));
		const [pending] = said.state.chat.outbox;

		if (pending === undefined) throw new Error("the outbox should hold the message");
		(await h.drive(h.sim.sendChat(pending.id, pending.text))).unwrap("sent");
		await h.crash();
		await h.restart();
		h.agent.passive = true;
		await h.run(3000);
		expect(h.sim.chat.sent).toHaveLength(1);
		expect(h.runtime.state.chat.outbox).toEqual([]);
	});
});

describe("chat the agent cannot have", () => {
	test("a game restart is a gap the journal reports and the model is not told, and what comes after is delivered", async () => {
		const h = await make();
		await h.run(3000);
		await h.player("keep before", "alex");
		h.sim.chat.reboot();
		await h.player("keep after", "alex");
		await h.run(15_000);
		const journal = await h.runtime.controller.journal();
		const gaps = journal.flatMap((e) => (e.kind === "chat-gap" ? [e] : []));
		expect(gaps).toHaveLength(1);
		expect(gaps[0]?.lost).toBeNull();
		expect(chatInConversation(h).map((t) => [t.includes("before"), t.includes("after")])).toEqual([
			[true, false],
			[false, true],
		]);
		expect(h.runtime.notices.some((n) => /lost|gap|missed/i.test(n.notice.text))).toBe(false);
		const recallable = new Set(journalLines(journal).map((line) => line.text));
		expect([...recallable].filter((line) => !line.includes("wrote in chat") && /chat/i.test(line))).toEqual([]);
	});

	test("messages the game dropped before the agent read them are a gap that counts them, and the rest are delivered", async () => {
		const h = await make({ sim: { chatCapacity: 3 } });
		await h.run(3000);
		await h.player("keep zero", "alex");
		await h.crash();

		for (let i = 1; i <= 7; i++) h.sim.chat.arrive("alex", `keep ${i}`);
		await h.restart();
		h.agent.passive = true;
		await h.run(15_000);
		const gaps = (await h.runtime.controller.journal()).flatMap((e) => (e.kind === "chat-gap" ? [e] : []));
		expect(gaps.map((g) => g.lost)).toEqual([4]);
		const wanted = ["keep zero", "keep 5", "keep 6", "keep 7"];
		expect(chatInConversation(h).map((t) => wanted.find((w) => t.includes(`"${w}"`)))).toEqual(wanted);
	});

	test("a message that arrives while the run is starting, after the chat was first read and before the loop reads it again, is delivered once", async () => {
		const h = await Harness.create({ ignoreMessagesWith: "keep" });
		open.push(h);
		const dispatch = h.runtime.dispatch.bind(h.runtime);
		h.runtime.dispatch = (body) => {
			if (body.kind === "boot") h.sim.chat.arrive("alex", "keep right at the start");

			return dispatch(body);
		};

		await h.start();
		await h.run(15_000);
		expect(chatInConversation(h)).toHaveLength(1);
		expect(h.runtime.state.chat.undelivered).toEqual([]);
	});

	test("messages that were in the game before the run started are not the run's", async () => {
		const h = await Harness.create({ ignoreMessagesWith: "keep" });
		open.push(h);
		h.sim.chat.arrive("alex", "keep from long ago");
		await h.start();
		await h.run(3000);
		expect(chatInConversation(h)).toEqual([]);
		await h.player("keep now", "alex");
		await h.run(15_000);
		expect(chatInConversation(h)).toHaveLength(1);
	});
});
