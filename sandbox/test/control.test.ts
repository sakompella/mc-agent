import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { type Controlled, Ownership } from "../src/control.ts";
import type { ActionOutcome } from "../src/protocol.ts";

type Execution = { id: string };

type Step = { kind: "take" | "release" | "pause" | "resume" | "settle"; who: number };

const EXECUTIONS: Execution[] = [{ id: "a" }, { id: "b" }, { id: "c" }];

/** A game whose key releases finish only when the test settles them, in any order. */
const deferredGame = () => {
	const pending: (() => void)[] = [];
	const released: ActionOutcome = { ok: false, error: { kind: "ClientGone", phase: "dispatch" } };

	const stop = (): Promise<ActionOutcome> => new Promise((resolve) => pending.push(() => resolve(released)));

	return { game: { events: { append: () => undefined }, stop } satisfies Controlled, pending };
};

test("property: however the old holders' key releases finish, control moves are heard in the order they happen, so the last one names the holder, and every take from a holder is heard, paused or not", async () => {
	const step = gs.tuples(gs.sampledFrom<Step["kind"]>(["take", "take", "release", "pause", "resume", "settle", "settle"]), gs.integers({ minValue: 0, maxValue: 2 })).map(([kind, who]): Step => ({ kind, who }));

	await hegel.testAsync(async (tc) => {
		const { game, pending } = deferredGame();
		const moved: [string | null, string | null][] = [];
		const taken: [string, string][] = [];
		const control = new Ownership<Execution>(game, { moved: (from, to) => moved.push([from?.id ?? null, to?.id ?? null]), taken: (from, by) => taken.push([from.id, by.id]) });
		const handoffs: Promise<unknown>[] = [];
		const takes: [string, string][] = [];
		let holder: Execution | null = null;

		for (const { kind, who } of tc.draw(gs.arrays(step, { maxSize: 24 }))) {
			const execution = EXECUTIONS[who] ?? EXECUTIONS[0];

			if (execution === undefined) throw new Error("no execution");

			if (kind === "take") {
				if (holder !== null && holder !== execution) takes.push([holder.id, execution.id]);
				holder = execution;
				handoffs.push(control.grant(execution));
			} else if (kind === "release") {
				if (holder === execution) holder = null;
				handoffs.push(control.revoke(execution));
			} else if (kind === "pause") handoffs.push(control.pause());
			else if (kind === "resume") control.resume();
			else pending.splice(who % Math.max(pending.length, 1), 1)[0]?.();
		}

		while (pending.length > 0) pending.pop()?.();
		await Promise.all(handoffs);

		const sending = EXECUTIONS.find((execution) => control.holds(execution))?.id ?? null;

		expect(moved.every(([from], index) => from === (moved[index - 1]?.[1] ?? null))).toBe(true);
		expect(moved.at(-1)?.[1] ?? null).toBe(sending);
		expect(taken).toEqual(takes);
	});
});
