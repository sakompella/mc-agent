import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type ChatArrival, chatEventFor, chatIntake, chatNotice, chatRequestId } from "../../sandbox/src/bridge/chat.ts";
import type { AgentSession, EventBody, SessionEvent } from "../../sandbox/src/bridge/domain.ts";
import { bootId, eventId, instant } from "../../sandbox/src/bridge/ids.ts";
import { initialSession, reduce } from "../src/reduce.ts";
import { SimChat } from "../../sandbox/test/sim/sim-chat.ts";
import { arrival, profile, SESSION } from "./support.ts";

/** A session taking events one at a time, journaling every one it is given, as the controller does. */
class Journaled {
	state: AgentSession = initialSession(SESSION, profile);
	readonly journal: SessionEvent[] = [];
	readonly deliveries: ChatArrival[] = [];

	dispatch(body: EventBody): void {
		const event = { ...body, id: eventId(this.journal.length + 1), at: instant(1000) };
		const { state, effects } = reduce(this.state, event);
		this.state = state;
		this.journal.push(event);

		for (const effect of effects) if (effect.kind === "deliver-chat") this.deliveries.push(effect.arrival);
	}

	/** What the runtime does with one read: the sync event the cursor needs, then each arrival the journal does not have. */
	take(read: ReturnType<SimChat["read"]>): void {
		const intake = chatIntake(this.state.chat.cursor, read);

		if (intake.sync !== null) this.dispatch(intake.sync);

		for (const a of intake.arrivals) {
			const body = chatEventFor(this.state.chat.cursor, a);

			if (body !== null) this.dispatch(body);
		}
	}

	/** The read the runtime makes: after the cursor, or after 0 when the mod is in another boot. */
	readFrom(mod: SimChat): ReturnType<SimChat["read"]> {
		const { cursor } = this.state.chat;

		return mod.read(cursor !== null && cursor.boot === mod.boot ? cursor.seq : 0);
	}
}

const chatEvents = (journal: readonly SessionEvent[]): ChatArrival[] => journal.flatMap((e) => (e.kind === "chat" ? [e.arrival] : []));

describe("taking chat into the journal", () => {
	test("a message that was already taken, in any order or number of repeats, is journaled once and in order", () => {
		hegel.test((tc) => {
			const boots = [bootId("mod-a"), bootId("mod-b"), bootId("mod-c")];
			const session = new Journaled();
			const fetches = tc.draw(gs.arrays(gs.arrays(gs.integers({ minValue: 1, maxValue: 12 }), { maxSize: 14 }), { maxSize: 12 }));
			const seen = new Set<string>();

			// a boot never comes back once a later one has been read, so the boots a run sees only go forward
			let boot = 0;

			for (const seqs of fetches) {
				if (tc.draw(gs.integers({ minValue: 0, maxValue: 5 })) === 0 && boot < boots.length - 1) boot += 1;

				for (const seq of seqs) {
					const a = arrival(seq, `m${seq}`, "alex", false, boots[boot]);
					seen.add(`${a.boot}/${a.seq}`);
					const body = chatEventFor(session.state.chat.cursor, a);

					if (body !== null) session.dispatch(body);
				}
			}

			const journaled = chatEvents(session.journal);
			expect(new Set(journaled.map((a) => `${a.boot}/${a.seq}`)).size).toBe(journaled.length);

			for (const b of boots) {
				const seqs = journaled.filter((a) => a.boot === b).map((a) => a.seq);
				expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
				expect(new Set(seqs).size).toBe(seqs.length);
			}

			for (const a of journaled) expect(seen.has(`${a.boot}/${a.seq}`)).toBe(true);
		});
	});

	test("with a mod that restarts, drops arrivals and loses answers, every arrival the run saw is journaled once or inside a gap or start the journal reports", () => {
		hegel.test((tc) => {
			const mod = new SimChat({ salt: "p", capacity: tc.draw(gs.integers({ minValue: 1, maxValue: 6 })) });
			const session = new Journaled();
			const produced = new Map<string, ChatArrival>();
			const ops = tc.draw(gs.arrays(gs.sampledFrom(["arrive", "arrive", "arrive", "own", "system", "poll", "poll", "poll-twice", "lost-answer", "reboot"] as const), { maxSize: 90 }));
			let pending: ReturnType<SimChat["read"]> | null = null;

			for (const op of ops) {
				if (op === "arrive" || op === "own" || op === "system") {
					const made = mod.arrive(op === "system" ? null : "alex", `t${tc.draw(gs.integers({ minValue: 0, maxValue: 3 }))}`, op === "own");
					produced.set(`${made.boot}/${made.seq}`, made);
				} else if (op === "reboot") mod.reboot();
				else if (op === "lost-answer") pending = session.readFrom(mod);
				else {
					session.take(session.readFrom(mod));

					// a late duplicate of a read made in this boot; a read of an older boot never arrives after a newer one, since polls do not overlap

					if (op === "poll-twice") session.take(pending !== null && pending.boot === mod.boot ? pending : session.readFrom(mod));
				}
			}

			session.take(session.readFrom(mod));

			// each journaled arrival is a real one, once, and an own arrival is journaled and delivered to no one
			const journaled = chatEvents(session.journal);
			expect(new Set(journaled.map((a) => `${a.boot}/${a.seq}`)).size).toBe(journaled.length);

			for (const a of journaled) expect(produced.get(`${a.boot}/${a.seq}`)).toEqual(a);
			expect(session.deliveries.every((a) => !a.own)).toBe(true);
			expect(session.deliveries).toEqual(journaled.filter((a) => !a.own));

			// replaying the journal's own jumps: every number up to where the run reached in a boot is an arrival or inside a reported jump
			const cursorBefore = new Map<string, number>();
			const covered = new Map<string, Set<number>>();

			const mark = (boot: string, from: number, to: number): void => {
				const set = covered.get(boot) ?? new Set<number>();

				for (let s = from; s <= to; s++) set.add(s);
				covered.set(boot, set);
			};

			for (const e of session.journal) {
				if (e.kind === "chat") {
					mark(e.arrival.boot, e.arrival.seq, e.arrival.seq);
					cursorBefore.set(e.arrival.boot, e.arrival.seq);
				} else if (e.kind === "chat-start" || e.kind === "chat-gap") {
					mark(e.boot, (cursorBefore.get(e.boot) ?? 0) + 1, e.after);
					cursorBefore.set(e.boot, e.after);
				}
			}

			for (const [boot, reached] of cursorBefore) for (let s = 1; s <= reached; s++) expect(covered.get(boot)?.has(s)).toBe(true);
		});
	});

	test("one chat arrival changes the session by its cursor and its delivery and nothing else", () => {
		hegel.test((tc) => {
			const session = new Journaled();
			const before = JSON.stringify({ ...session.state, cursor: 0, chat: null });
			const text = tc.draw(gs.text({ minSize: 1, maxSize: 200 }));
			const sender = tc.draw(gs.optional(gs.text({ minSize: 1, maxSize: 16 })));
			const own = tc.draw(gs.booleans());
			const a = arrival(1, text, sender, own);
			session.dispatch({ kind: "chat", arrival: a });
			expect(JSON.stringify({ ...session.state, cursor: 0, chat: null })).toBe(before);
			expect(session.state.chat.cursor).toEqual({ boot: a.boot, seq: 1 });
			expect(session.state.chat.undelivered).toEqual(own ? [] : [a]);
			expect(session.deliveries).toEqual(own ? [] : [a]);
		});
	});

	test("the delivery is acknowledged once the conversation has it, and not before", () => {
		const session = new Journaled();
		const a = arrival(1, "hello");
		session.dispatch({ kind: "chat", arrival: a });
		expect(session.state.chat.undelivered).toEqual([a]);
		session.dispatch({ kind: "chat-delivered", boot: a.boot, seq: a.seq });
		expect(session.state.chat.undelivered).toEqual([]);
	});
});

describe("how a chat message is put to the model", () => {
	test("the notice quotes the text and names the sender, a system message has none, and every sender is worded the same way", () => {
		hegel.test((tc) => {
			const body = tc.draw(gs.text({ minSize: 1, maxSize: 100 }));
			const named = chatNotice(arrival(1, body, "alex"));
			const system = chatNotice(arrival(1, body, null));
			expect(named).toContain("alex");
			expect(named).toContain(`"${arrival(1, body).text}"`);
			expect(system).toContain(`"${arrival(1, body).text}"`);
			expect(chatNotice(arrival(1, body, "bob")).replace("bob", "alex")).toBe(named);
		});
	});

	test("the conversation's key for an arrival differs for any other arrival", () => {
		hegel.test((tc) => {
			const a = { boot: bootId(tc.draw(gs.fromRegex("[a-z]{1,4}-[0-9]"))), seq: tc.draw(gs.integers({ minValue: 1, maxValue: 99 })) };
			const b = { boot: bootId(tc.draw(gs.fromRegex("[a-z]{1,4}-[0-9]"))), seq: tc.draw(gs.integers({ minValue: 1, maxValue: 99 })) };
			expect(chatRequestId(a) === chatRequestId(b)).toBe(a.boot === b.boot && a.seq === b.seq);
		});
	});
});
