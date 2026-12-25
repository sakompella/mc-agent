import { Match, Predicate, Schema, type Types } from "effect";
import { round } from "@lamo/core/python-numbers";
import { availabilityOf, type startedOffWorld, statusOf } from "./availability.ts";
import { peakRateOf, type VerifierSpec } from "./bench-scoring.ts";
import type { AgentReport } from "./contestant.ts";
import { milestoneFraction } from "./milestone-scoring.ts";
import type { Validity, Verifier } from "./run-files.ts";
import type { End, ScoreFields } from "./scoring.ts";

/** How a team run (ADR-0048) is scored: the team's score from its players', and each player's record of it. */

/** Bump when how a team's score is made from its players' changes, so team scores made otherwise are not compared. */
const TEAM_SCORE_REVISION = 2;

/** The verifier a team run's records name: the task's, as a team's, so a team's score is never compared with a player's alone (ADR-0048) or with a team's made otherwise. */
export const teamVerifierId = (verifier: string): string => `team${TEAM_SCORE_REVISION}-${verifier}`;

/** The players' values of the bench field `name`, where they are numbers. */
const numbers = (all: ReadonlyArray<ScoreFields>, name: string): ReadonlyArray<number> =>
	all.flatMap((fields) => {
		const value = fields.bench?.[name];

		return Predicate.isNumber(value) ? [value] : [];
	});

const sumOf = (values: ReadonlyArray<number>): number => values.reduce((total, value) => total + value, 0);

const Samples = Schema.Array(Schema.Tuple([Schema.Number, Schema.Number]));

/** The team's count at each poll time every player has a sample at, the players' counts summed; a poll a player missed is not filled in. */
const combinedSamples = (all: ReadonlyArray<ScoreFields>): ReadonlyArray<readonly [number, number]> => {
	const series = all.map((fields) => new Map(Schema.decodeUnknownSync(Samples)(fields.bench?.["samples"])));

	return [...(series[0]?.keys() ?? [])].flatMap((at) => {
		const counts = series.map((counted) => counted.get(at));

		return counts.every(Predicate.isNumber) ? [[at, sumOf(counts)] as const] : [];
	});
};

/**
 * The rewards and bench fields of the team's score that `spec`'s verifier gives a team meaning, from the players' scores `all` and the team's `milestones`: counted inventory rewards
 * summed (ADR-0048); a helper's inventory every player reads once, at its most; the closest any player came; the question's answer and when it was first asked; the share of the
 * steps the team reached; and a throughput's peak over the team's combined counts. A field without a team meaning, such as what each player said, stays in each player's own score.
 */
const kindFields = (spec: VerifierSpec, all: ReadonlyArray<ScoreFields>, milestones: Readonly<Record<string, number>>): Pick<ScoreFields, "rewards" | "bench"> =>
	Match.value(spec).pipe(
		Match.discriminatorsExhaustive("kind")({
			Advancement: (goal) => (goal.milestones === undefined ? {} : { rewards: { milestone_fraction: milestoneFraction(goal.milestones, milestones) } }),
			Unscored: () => ({}),
			Score: () => ({}),
			Holds: (holds) => (holds.holder === null ? {} : { bench: { most_held: Math.max(0, ...numbers(all, "most_held")) } }),
			Near: () => {
				const closest = numbers(all, "closest");

				return { bench: { closest: closest.length === 0 ? null : Math.min(...closest) } };
			},
			Answer: (answer) => {
				const asked = numbers(all, "asked_s");

				return { bench: { asked_s: asked.length === 0 ? null : Math.min(...asked), answer: answer.answer } };
			},
			PeakRate: (rate) => {
				const samples = combinedSamples(all);
				const peak = peakRateOf(samples, rate.window_s);

				return { rewards: { peak_rate: peak }, bench: { total: samples.at(-1)?.[1] ?? 0, peak_rate_per_min: peak, samples: samples.map(([at, count]) => [at, count]) } };
			},
			GoalAndBonus: (bonus) => {
				const held = sumOf(numbers(all, bonus.bonus.field));

				return { rewards: { [bonus.bonus.field]: held }, bench: { [bonus.bonus.field]: held } };
			},
			Milestones: (steps) => {
				const reached = steps.steps.filter((step) => step.name in milestones).length;

				return {
					rewards: { milestone_fraction: milestoneFraction(steps.steps, milestones) },
					bench: { milestones_reached: reached, milestones_total: steps.steps.length },
				};
			},
		}),
	);

/**
 * The team's score from each player's score, by player, all scored by `spec`: done when any player is, at the earliest; each milestone at the first player to reach it; the farthest
 * any player got from the start; and the fields `kindFields` gives the verifier's kind, with `done` 1 or 0 among the rewards.
 */
export const teamFields = (spec: VerifierSpec, byPlayer: Readonly<Record<string, ScoreFields>>): ScoreFields => {
	const all = Object.values(byPlayer);
	const doneAt = all.flatMap((fields) => (fields.done && fields.time_to_done_s !== null ? [fields.time_to_done_s] : []));
	const milestones: Record<string, number> = {};

	for (const fields of all) for (const [name, at] of Object.entries(fields.milestones ?? {})) milestones[name] = Math.min(milestones[name] ?? Infinity, at);
	const own = kindFields(spec, all, milestones);

	return {
		done: all.some((fields) => fields.done),
		time_to_done_s: doneAt.length === 0 ? null : Math.min(...doneAt),
		milestones,
		rewards: { ...own.rewards, done: all.some((fields) => fields.done) ? 1 : 0 },
		bench: { ...own.bench, max_distance_from_start: Math.max(0, ...numbers(all, "max_distance_from_start")) },
	};
};

/** The first end a player's score ends the team's run with: a player who met the objective ends it for all; a player's own end (a death in a one-life task) does not. */
export const teamEnd = (ends: ReadonlyArray<End | undefined>): End | undefined => (ends.includes("done") ? "done" : undefined);

/**
 * A player's verifier record of a team run: the team's score, with the player's own score, the team run's id and, where its verifier records one, the player's own reply
 * (`said`, which has no team meaning) among the bench fields.
 */
export const teamVerifier = (team: ScoreFields, own: ScoreFields | undefined, run: { readonly id: string; readonly end: string; readonly runS: number; readonly deaths: number }): Verifier => {
	const bench: Schema.MutableJsonObject = {
		...team.bench,
		team_run: run.id,
		player: own === undefined ? null : { done: own.done, time_to_done_s: own.time_to_done_s, milestones: own.milestones ?? {}, rewards: own.rewards ?? {} },
	};

	const said = own?.bench?.["said"];

	if (Predicate.isString(said) || said === null) bench["said"] = said;

	return {
		rewards: { done: team.done ? 1.0 : 0.0, ...team.rewards },
		end: run.end,
		done: team.done,
		time_to_done_s: team.time_to_done_s,
		run_s: round(run.runS, 1),
		milestones: team.milestones ?? {},
		deaths: run.deaths,
		bench,
	};
};

/**
 * A player's validity in a team run, from its agent's report, what the server's telemetry says (whether it lost events, whether the player started off the task's world)
 * and the client options the run changed on its own client. The team's game plays on while one agent waits
 * out a rate limit or its control is out, so nothing is frozen and each outage counts against its player.
 */
export const memberValidity = (
	report: AgentReport | undefined,
	telemetry: { readonly lost: boolean; readonly offWorld: ReturnType<typeof startedOffWorld> },
	optionsChanged: ReadonlyArray<string>,
): Validity => {
	const rateLimitedCalls = report?.rateLimitedCalls ?? 0;
	const agentOutcome = report?.agentOutcome ?? null;
	const availability = report === undefined ? undefined : availabilityOf(report.pauses.outages, false);
	const unresumed = report?.pauses.unresumed ?? false;

	const validity: Types.Mutable<Validity> = {
		status: statusOf({
			optionsChanged,
			telemetryLost: telemetry.lost,
			offWorld: telemetry.offWorld,
			rateLimitedCalls,
			agentOutcome,
			unresumed,
			availability,
			inputsApplied: report?.usage.inputs_applied,
		}),
		client_options_changed: optionsChanged,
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
