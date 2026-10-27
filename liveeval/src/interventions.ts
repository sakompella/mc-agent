import { Effect, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import type { Reconcile, Sent } from "./run-record.ts";

/**
 * SIGKILL to the agent's process group followed by `reconcile`, at `at_s` seconds of play after the contestant started: an intended crash,
 * scored as an expected end. It is taken at the first poll at or after its time. The agent sees nothing of the plan.
 */
export const Kill = Schema.Struct({
	kind: Schema.Literal("kill"),
	at_s: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0, { message: "a kill's time is seconds of play, 0 or more" }))),
});

export type Kill = typeof Kill.Type;

/** A run's plan as it is carried out: what was planned, and what was sent so far. */
export interface Interventions {
	readonly steps: ReadonlyArray<Kill>;
	readonly sent: ReadonlyArray<typeof Sent.Type>;
}

export const plan = (kill: Kill | undefined): Interventions => ({ steps: kill === undefined ? [] : [kill], sent: [] });

/**
 * Takes the next step if it is due by `at`, killing the agent with `kill`. `killed` is true once the agent was killed, which ends the run.
 */
export const due = <E, R>(
	interventions: Interventions,
	at: number,
	kill: Effect.Effect<typeof Reconcile.Type, E, R>,
): Effect.Effect<{ readonly interventions: Interventions; readonly killed: boolean }, E, R> => {
	const step = interventions.steps[interventions.sent.length];

	if (step === undefined || step.at_s > at) return Effect.succeed({ interventions, killed: false });

	return Effect.map(kill, (reconcile) => ({
		interventions: { ...interventions, sent: [...interventions.sent, { kind: step.kind, at_s: step.at_s, sent_s: round(at, 1), signal: "SIGKILL", reconcile }] },
		killed: true,
	}));
};
