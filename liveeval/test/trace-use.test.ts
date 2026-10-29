import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { TraceLine } from "../../sandbox/src/records.ts";
import { traceUse } from "../src/programming-agent.ts";

interface Spend {
	readonly input: number;
	readonly output: number;
	readonly cost: number;
}

const line = (kind: "turn" | "compaction", at: number, { input, output, cost }: Spend): TraceLine => ({
	run: "x",
	execution: null,
	span: `${kind}${at}`,
	parent: null,
	kind,
	name: kind === "turn" ? "main" : "summary",
	start: new Date(Date.UTC(2026, 9, 28, 21, 0, at)).toISOString(),
	end: new Date(Date.UTC(2026, 9, 28, 21, 0, at + 1)).toISOString(),
	status: "ok",
	attrs: { tokens: { input, output, cacheRead: 0, cacheWrite: 0 }, cost },
});

const spends = gs.arrays(
	gs
		.tuples(gs.integers({ minValue: 0, maxValue: 100_000 }), gs.integers({ minValue: 0, maxValue: 10_000 }), gs.integers({ minValue: 0, maxValue: 5_000 }))
		.map(([input, output, cents]): Spend => ({ input, output, cost: cents / 100 })),
	{ maxSize: 8 },
);

const total = (all: ReadonlyArray<Spend>, pick: (spend: Spend) => number): number => all.reduce((sum, spend) => sum + pick(spend), 0);

test("for any turns and compaction summaries, the run's cost and tokens are their sum, its turns count only the turns, and its model calls count the summaries on their own", () => {
	hegel.test((tc) => {
		const turns = tc.draw(spends);
		const summaries = tc.draw(spends);
		const all = [...turns, ...summaries];
		const { usage } = traceUse([...turns.map((spend, at) => line("turn", at, spend)), ...summaries.map((spend, at) => line("compaction", at, spend))]);

		expect(usage.mind_turns).toBe(turns.length);
		expect(usage.model_calls["mind"]).toBe(turns.length);
		expect(usage.model_calls["compaction"]).toBe(summaries.length === 0 ? undefined : summaries.length);
		expect(usage.tokens).toEqual({ input: total(all, (spend) => spend.input), output: total(all, (spend) => spend.output), cache_read: 0, cache_write: 0 });

		if (all.length === 0) expect(usage.cost_usd).toBeNull();
		else
			expect(usage.cost_usd).toBeCloseTo(
				total(all, (spend) => spend.cost),
				6,
			);
	});
});
