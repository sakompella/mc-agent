import { type Types, Predicate } from "effect";
import { round } from "@lamo/core/python-numbers";
import { availabilityOf, type startedOffWorld, statusOf } from "./availability.ts";
import type { AgentReport } from "./contestant.ts";
import type { Validity, Verifier } from "./run-files.ts";
import type { End, ScoreFields } from "./scoring.ts";

/** How a team run (ADR-0048) is scored: the team's score from its players', and each player's record of it. */

/**
 * The team's score from each player's score, by player: done when any player is, at the earliest; each milestone at the first player to reach it; the rewards
 * summed over the players (ingots held by the team, say), `done` 1 or 0; the bench fields summed where they are numbers.
 */
export const teamFields = (byPlayer: Readonly<Record<string, ScoreFields>>): ScoreFields => {
	const all = Object.values(byPlayer);
	const doneAt = all.flatMap((fields) => (fields.done && fields.time_to_done_s !== null ? [fields.time_to_done_s] : []));
	const milestones: Record<string, number> = {};
	const rewards: Record<string, number> = {};
	const bench: Record<string, number> = {};

	for (const fields of all) {
		for (const [name, at] of Object.entries(fields.milestones ?? {})) milestones[name] = Math.min(milestones[name] ?? Infinity, at);

		for (const [name, value] of Object.entries(fields.rewards ?? {})) rewards[name] = (rewards[name] ?? 0) + value;

		for (const [name, value] of Object.entries(fields.bench ?? {})) if (Predicate.isNumber(value)) bench[name] = (bench[name] ?? 0) + value;
	}

	return {
		done: all.some((fields) => fields.done),
		time_to_done_s: doneAt.length === 0 ? null : Math.min(...doneAt),
		milestones,
		rewards: { ...rewards, done: all.some((fields) => fields.done) ? 1 : 0 },
		bench,
	};
};

/** The first end a player's score ends the team's run with: a player who met the objective ends it for all; a player's own end (a death in a one-life task) does not. */
export const teamEnd = (ends: ReadonlyArray<End | undefined>): End | undefined => (ends.includes("done") ? "done" : undefined);

/** A player's verifier record of a team run: the team's score, with the player's own score and the team run's id among the bench fields. */
export const teamVerifier = (team: ScoreFields, own: ScoreFields | undefined, run: { readonly id: string; readonly end: string; readonly runS: number; readonly deaths: number }): Verifier => ({
	rewards: { done: team.done ? 1.0 : 0.0, ...team.rewards },
	end: run.end,
	done: team.done,
	time_to_done_s: team.time_to_done_s,
	run_s: round(run.runS, 1),
	milestones: team.milestones ?? {},
	deaths: run.deaths,
	bench: {
		...team.bench,
		team_run: run.id,
		player: own === undefined ? null : { done: own.done, time_to_done_s: own.time_to_done_s, milestones: own.milestones ?? {}, rewards: own.rewards ?? {} },
	},
});

/**
 * A player's validity in a team run, from its agent's report. The team's game plays on while one agent waits out a rate limit or its control is out, so nothing is frozen and
 * each outage counts against its player.
 */
export const memberValidity = (report: AgentReport | undefined, offWorld: ReturnType<typeof startedOffWorld>): Validity => {
	const rateLimitedCalls = report?.rateLimitedCalls ?? 0;
	const agentOutcome = report?.agentOutcome ?? null;
	const availability = report === undefined ? undefined : availabilityOf(report.pauses.outages, false);
	const unresumed = report?.pauses.unresumed ?? false;

	const validity: Types.Mutable<Validity> = {
		status: statusOf({ optionsChanged: [], offWorld, rateLimitedCalls, agentOutcome, unresumed, availability, inputsApplied: report?.usage.inputs_applied }),
		// The team's game is never frozen.
		paused_s: 0,
		unresumed_wait: unresumed,
		rate_limited_calls: rateLimitedCalls,
		agent_outcome: agentOutcome,
	};

	if (report !== undefined) {
		validity.rate_limit_waits = report.pauses.waits.count;
		validity.rate_limit_wait_s = round(report.pauses.waits.waitS, 1);
	}

	if (availability !== undefined) validity.availability = availability;

	return validity;
};
