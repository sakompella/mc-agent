import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcceptedAction, ActionOutcome, Rejection } from "../../sandbox/src/bridge/domain.ts";
import { bridgeInstant, commandId, instant, observationId, decisionId } from "../../sandbox/src/bridge/ids.ts";
import { type StepLine, StepLog } from "../src/live/steps.ts";
import { gameScreen, move, Rig, t } from "./support.ts";

/** A step log fed the way `episode.ts` feeds it: every durable event, then the refusals its transition asked for. */
class Feed {
	readonly file = join(mkdtempSync(join(tmpdir(), "steps-")), "steps.jsonl");
	readonly log = new StepLog(this.file, (at) => at, () => null);
	private events = 0;
	private effects = 0;

	constructor(readonly rig: Rig) {}

	flush(): this {
		for (const event of this.rig.journal.slice(this.events)) this.log.onEvent(event);
		this.events = this.rig.journal.length;

		for (const effect of this.rig.effects.slice(this.effects)) if (effect.kind === "refused") this.log.onRefusal(effect);
		this.effects = this.rig.effects.length;

		return this;
	}

	lines(): StepLine[] {
		const text = readFileSync(this.file, "utf8");

		// SAFETY: the file was written by StepLog, whose lines are StepLine.
		return text
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as StepLine);
	}
}

/** The first move of an instruction, proposed and waiting for the bridge. */
const proposedMove = (rig: Rig): AcceptedAction => {
	rig.returned(rig.start(), move());
	const { hold } = rig.state.control;

	if (hold?.kind !== "proposed") throw new Error("the move should be proposed");

	return hold.action;
};

const terminal = (rig: Rig, action: AcceptedAction, outcome: ActionOutcome): void => {
	rig.send({ kind: "action", action: action.id, state: { kind: "terminal", id: action.id, action, outcome } });
};

describe("the step log writes every decision outcome, not only the applied ones", () => {
	test("a reply refused because the world changed is a line with its reason, the real latency and dropped_stale", () => {
		const rig = new Rig().boot().instruct();
		const feed = new Feed(rig);
		const started = rig.start();
		feed.flush();
		rig.advance(2000).signal({ kind: "death", seen: t("died") }, gameScreen());
		rig.advance(500).returned(started, move());
		feed.flush();
		const [line, ...rest] = feed.lines();
		expect(rest).toEqual([]);
		expect(line).toMatchObject({ path: "movement", control: "forward", amount: 500, decision: started.decision, action: null, refused: "stale-basis", dropped_stale: true, timeout: false, error: null, latency_ms: 2500, frame_age_ms: 2550 });
	});

	test("only the refusals that mean the world changed since the picture count as dropped stale", () => {
		const rig = new Rig().boot();
		const feed = new Feed(rig);
		const observation = observationId("o1");
		const refuse = (reason: Rejection) => feed.log.onRefusal({ path: "movement", proposal: move(), reason, decision: decisionId(1), basedOn: observation, at: instant(10) });
		const reasons: Rejection[] = ["intervening-input", "stale-basis", "wrong-owner", "mode"];

		for (const reason of reasons) refuse(reason);
		expect(feed.lines().map((l) => [l.refused, l.dropped_stale])).toEqual([
			["intervening-input", true],
			["stale-basis", true],
			["wrong-owner", false],
			["mode", false],
		]);
	});

	test("an accepted action the input controller then rejects without applying it is a refused line too", () => {
		const rig = new Rig().boot().instruct();
		const feed = new Feed(rig);
		const action = proposedMove(rig);
		terminal(rig, action, { kind: "rejected", reason: "stale-fence" });
		feed.flush();
		expect(feed.lines().map((l) => [l.action, l.refused, l.decision])).toEqual([[action.id, "stale-fence", action.decision]]);
	});

	test("an applied action is one line with no refusal, and ending in a rejection afterwards adds none", () => {
		const rig = new Rig().boot().instruct();
		const feed = new Feed(rig);
		const action = proposedMove(rig);
		rig.send({ kind: "action", action: action.id, state: { kind: "running", action, command: commandId("c1"), appliedAt: bridgeInstant(1), appliedLocal: instant(rig.t) } });
		terminal(rig, action, { kind: "rejected", reason: "expired" });
		feed.flush();
		expect(feed.lines().map((l) => [l.action, l.refused, l.dropped_stale])).toEqual([[action.id, null, false]]);
	});

	test("lines are numbered in the order they are written", () => {
		const rig = new Rig().boot();
		const feed = new Feed(rig);
		rig.returned(rig.start(), move());
		rig.returned(rig.start(), move());
		feed.flush();
		expect(feed.lines().map((l) => l.step)).toEqual([1, 2]);
		expect(feed.log.count).toBe(2);
	});
});
