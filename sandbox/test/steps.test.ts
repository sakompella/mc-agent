import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { once, runSteps, type Step } from "../src/steps.ts";

type Plan = { fails: boolean; inner: boolean[] };

test("property: every step runs in order whichever steps throw, and each failure is named under its step in the order it happened", async () => {
	await hegel.testAsync(async (tc) => {
		const plans = tc.draw(gs.arrays(gs.record({ fails: gs.booleans(), inner: gs.arrays(gs.booleans(), { maxSize: 3 }) }), { maxSize: 6 })) satisfies Plan[];
		const ran: string[] = [];

		const steps: Step[] = plans.map((plan, i) => ({
			name: `s${i}`,
			run: async () => {
				ran.push(`s${i}`);

				if (plan.fails) throw new Error(`boom ${i}`);

				return plan.inner.flatMap((fails, j) => (fails ? [{ step: `t${j}`, message: `inner ${i}.${j}` }] : []));
			},
		}));

		const failures = await runSteps(steps);

		expect(ran).toEqual(plans.map((_, i) => `s${i}`));
		expect(failures).toEqual(
			plans.flatMap((plan, i) => (plan.fails ? [{ step: `s${i}`, message: `boom ${i}` }] : plan.inner.flatMap((fails, j) => (fails ? [{ step: `s${i}: t${j}`, message: `inner ${i}.${j}` }] : [])))),
		);
	});
});

test("a stop made once runs once, and every call answers what the first did", async () => {
	let runs = 0;
	const stop = once(async () => [{ step: "only", message: String(++runs) }]);
	const answers = await Promise.all([stop(), stop(), stop()]);

	expect(runs).toBe(1);
	expect(new Set(answers).size).toBe(1);
});
