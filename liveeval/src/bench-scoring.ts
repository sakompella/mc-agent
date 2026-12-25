import { Rcon, type RconUnavailable } from "@lamo/tools/rcon";
import { Effect, Match, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import { type Chat, numbersIn } from "./chat.ts";
import { milestoneFraction, Milestones, milestoneObjectives, milestoneScoring } from "./milestone-scoring.ts";
import { countItem, deathCount, hasAdvancement, readPosition, readScore } from "./replies.ts";
import { digest } from "./run-record.ts";
import type { Scoring } from "./scoring.ts";

/** Bump when how bench verifiers poll changes; a task's own changes bump its revision. */
const VERIFIER_REVISION = 1;

export const verifierId = (task: string, revision: number): string => `bench-${task}-${digest([VERIFIER_REVISION, task, revision])}`;

/** An advancement a player would see, named for the record. */
const Milestone = Schema.Struct({ name: Schema.String, advancement: Schema.String });

/** Done once the player holds `advancement`. Each of `milestones` records when the player first had it. */
const Advancement = Schema.Struct({ kind: Schema.Literal("Advancement"), poll_s: Schema.Number, advancement: Schema.String, milestones: Schema.optionalKey(Schema.Array(Milestone)) });

/** Done once `holder` (the contestant when null) carries at least `at_least` of `items` together, counted as `clear` counts. */
const Holds = Schema.Struct({ kind: Schema.Literal("Holds"), poll_s: Schema.Number, items: Schema.Array(Schema.String), at_least: Schema.Int, holder: Schema.NullOr(Schema.String) });

/**
 * A statistic (`criterion`, as `scoreboard objectives add` takes it) counted from the start of the run in an objective of its own. Done once
 * it reaches `at_least`; with `exactly`, done only when it stands at `at_least` for `quiet_s` seconds, and overshot once it passes it.
 */
const Score = Schema.Struct({
	kind: Schema.Literal("Score"),
	poll_s: Schema.Number,
	criterion: Schema.String,
	at_least: Schema.Int,
	exactly: Schema.Boolean,
	quiet_s: Schema.Number,
	objective: Schema.String,
});

/** Done once the player is within `within` blocks of the player `other`. */
const Near = Schema.Struct({ kind: Schema.Literal("Near"), poll_s: Schema.Number, other: Schema.String, within: Schema.Number });

/** `asker` asks `question` in chat; the player's first chat line or whisper after it is the answer, right when the only number it says is `answer`. */
const Answer = Schema.Struct({ kind: Schema.Literal("Answer"), poll_s: Schema.Number, asker: Schema.String, question: Schema.String, answer: Schema.Int });

/** A throughput score: the sum of `criteria` statistics and its best `window_s` rate per minute. Never done: the run goes to its cap. */
const PeakRate = Schema.Struct({ kind: Schema.Literal("PeakRate"), poll_s: Schema.Number, criteria: Schema.Array(Schema.String), window_s: Schema.Number });

/**
 * Done once the player carries a `goal`, and never ends the run: at its cap, what the player carries of `bonus.item` is the bonus, recorded
 * as `bonus.field` in the rewards and the bench fields. Each of `milestones` records when the player first had it.
 */
const GoalAndBonus = Schema.Struct({
	kind: Schema.Literal("GoalAndBonus"),
	poll_s: Schema.Number,
	goal: Schema.String,
	bonus: Schema.Struct({ item: Schema.String, field: Schema.String }),
	milestones: Schema.Array(Milestone),
});

/** Never done: free play of an objective with nothing to check, played to its cap. */
const Unscored = Schema.Struct({ kind: Schema.Literal("Unscored"), poll_s: Schema.Number });

/** A bench verifier as data, as `python_draws.py` exports it, free play's `Unscored`, and the micro-skill tasks' `Milestones`. */
export const VerifierSpec = Schema.Union([Advancement, Holds, Score, Near, Answer, PeakRate, GoalAndBonus, Unscored, Milestones]);

export type VerifierSpec = typeof VerifierSpec.Type;

export const WINDOW_S = 300.0;

type AdvancementMilestones = ReadonlyArray<typeof Milestone.Type>;

export const advancement = (name: string, milestones?: AdvancementMilestones): VerifierSpec =>
	milestones === undefined ? { kind: "Advancement", poll_s: 1.0, advancement: name } : { kind: "Advancement", poll_s: 1.0, advancement: name, milestones };

export const unscored: VerifierSpec = { kind: "Unscored", poll_s: 5.0 };

export const holds = (items: ReadonlyArray<string>, atLeast: number, holder: string | null = null): VerifierSpec => ({ kind: "Holds", poll_s: 1.0, items, at_least: atLeast, holder });

export const score = (criterion: string, atLeast: number, exactly = false): VerifierSpec => ({
	kind: "Score",
	poll_s: 1.0,
	criterion,
	at_least: atLeast,
	exactly,
	quiet_s: 30.0,
	objective: "bench_score",
});

export const near = (other: string, within: number): VerifierSpec => ({ kind: "Near", poll_s: 1.0, other, within });

export const answer = (asker: string, question: string, expected: number): VerifierSpec => ({ kind: "Answer", poll_s: 1.0, asker, question, answer: expected });

export const peakRate = (criteria: ReadonlyArray<string>): VerifierSpec => ({ kind: "PeakRate", poll_s: 5.0, criteria, window_s: WINDOW_S });

export const goalAndBonus = (goal: string, bonus: { readonly item: string; readonly field: string }, milestones: AdvancementMilestones): VerifierSpec => ({
	kind: "GoalAndBonus",
	poll_s: 1.0,
	goal,
	bonus,
	milestones,
});

/** The most counted in any `windowS` of play, per minute: a gain over two samples at most a window apart, divided by the whole window. */
export const peakRateOf = (samples: ReadonlyArray<readonly [number, number]>, windowS: number = WINDOW_S): number => {
	let best = 0;

	for (const [i, [start, before]] of samples.entries()) {
		for (const [at, after] of samples.slice(i + 1)) {
			if (at - start > windowS) break;
			best = Math.max(best, after - before);
		}
	}

	return round(best / (windowS / 60), 3);
};

const send = (command: string): Effect.Effect<void, RconUnavailable, Rcon> => Rcon.use((rcon) => Effect.asVoid(rcon.command(command)));

const objectivesOf = (criteria: ReadonlyArray<string>): string[] => criteria.map((_, index) => `bench_rate${index}`);

/** The objectives a verifier counts in, each with its criterion, made before the run and removed after it. */
const objectives = Match.type<VerifierSpec>().pipe(
	Match.discriminator("kind")("Score", (spec): ReadonlyArray<readonly [string, string]> => [[spec.objective, spec.criterion]]),
	Match.discriminator("kind")("PeakRate", (spec): ReadonlyArray<readonly [string, string]> => objectivesOf(spec.criteria).map((objective, index) => [objective, spec.criteria[index] ?? ""] as const)),
	Match.discriminator("kind")("Milestones", milestoneObjectives),
	Match.orElse((): ReadonlyArray<readonly [string, string]> => []),
);

export const prepare = (spec: VerifierSpec): Effect.Effect<void, RconUnavailable, Rcon> =>
	Effect.forEach(objectives(spec), ([objective, criterion]) => Effect.andThen(send(`scoreboard objectives remove ${objective}`), send(`scoreboard objectives add ${objective} ${criterion}`)), {
		discard: true,
	});

export const clear = (spec: VerifierSpec): Effect.Effect<void, RconUnavailable, Rcon> =>
	Effect.forEach(objectives(spec), ([objective]) => send(`scoreboard objectives remove ${objective}`), { discard: true });

type Spec<Kind extends VerifierSpec["kind"]> = Extract<VerifierSpec, { readonly kind: Kind }>;

const doneOnce = (doneAt: number | null) => (doneAt === null ? undefined : "done");

/** `seen`, with each of `milestones` not in it that `player` has at `at`. */
const firstSeen = (player: string, at: number, milestones: AdvancementMilestones, seen: Readonly<Record<string, number>>) =>
	Effect.map(
		Effect.filter(
			milestones.filter((milestone) => !(milestone.name in seen)),
			(milestone) => hasAdvancement(player, milestone.advancement),
		),
		(had) => ({ ...seen, ...Object.fromEntries(had.map((milestone) => [milestone.name, round(at, 1)])) }),
	);

const advancementScoring = (spec: Spec<"Advancement">, doneAt: number | null = null, seen: Readonly<Record<string, number>> = {}): Scoring => ({
	pollS: spec.poll_s,
	poll: (player, at) =>
		Effect.gen(function* () {
			const done = doneAt ?? ((yield* hasAdvancement(player, spec.advancement)) ? round(at, 1) : null);

			return advancementScoring(spec, done, spec.milestones === undefined ? seen : yield* firstSeen(player, at, spec.milestones, seen));
		}),
	end: () => doneOnce(doneAt),
	fields:
		spec.milestones === undefined
			? { done: doneAt !== null, time_to_done_s: doneAt, bench: {} }
			: { done: doneAt !== null, time_to_done_s: doneAt, milestones: seen, rewards: { milestone_fraction: milestoneFraction(spec.milestones, seen) }, bench: {} },
});

const holdsScoring = (spec: Spec<"Holds">, most = 0, doneAt: number | null = null): Scoring => ({
	pollS: spec.poll_s,
	poll: (player, at) =>
		Effect.map(
			Effect.forEach(spec.items, (item) => countItem(spec.holder ?? player, item)),
			(counts) => {
				const held = counts.reduce((total, count) => total + count, 0);

				return holdsScoring(spec, Math.max(most, held), doneAt ?? (held >= spec.at_least ? round(at, 1) : null));
			},
		),
	end: () => doneOnce(doneAt),
	fields: { done: doneAt !== null, time_to_done_s: doneAt, bench: { most_held: most } },
});

interface Counted {
	readonly count: number;
	readonly changedAt: number;
	readonly reachedAt: number | null;
	/** With `exactly`: the count stood at `at_least` for `quiet_s`. */
	readonly settled: boolean;
}

const scoreScoring = (spec: Spec<"Score">, counted: Counted = { count: 0, changedAt: 0.0, reachedAt: null, settled: false }): Scoring => {
	const done = spec.exactly ? counted.settled && counted.count === spec.at_least : counted.count >= spec.at_least;

	return {
		pollS: spec.poll_s,
		poll: (player, at) =>
			Effect.map(readScore(player, spec.objective), (count) => {
				const changed = count !== counted.count;
				const changedAt = changed ? round(at, 1) : counted.changedAt;
				const reachedAt = changed && count >= spec.at_least && counted.reachedAt === null ? round(at, 1) : counted.reachedAt;
				const settled = counted.settled || (spec.exactly && count === spec.at_least && at - changedAt >= spec.quiet_s);

				return scoreScoring(spec, { count, changedAt, reachedAt, settled });
			}),
		end: () => {
			if (!spec.exactly) return counted.count >= spec.at_least ? "done" : undefined;

			if (counted.count > spec.at_least) return "overshot";

			return counted.settled ? "done" : undefined;
		},
		fields: { done, time_to_done_s: done ? counted.reachedAt : null, bench: { count: counted.count } },
	};
};

const nearScoring = (spec: Spec<"Near">, closest: number | null = null, doneAt: number | null = null): Scoring => ({
	pollS: spec.poll_s,
	poll: (_player, at, [x, y, z]) =>
		Effect.map(readPosition(spec.other), ([ox, oy, oz]) => {
			const distance = Math.hypot(x - ox, y - oy, z - oz);

			return nearScoring(spec, round(closest === null ? distance : Math.min(closest, distance), 1), doneAt ?? (distance <= spec.within ? round(at, 1) : null));
		}),
	end: () => doneOnce(doneAt),
	fields: { done: doneAt !== null, time_to_done_s: doneAt, bench: { closest } },
});

interface Asked {
	readonly askedAt: number | null;
	readonly said: string | null;
	readonly answeredAt: number | null;
}

const answerScoring = (spec: Spec<"Answer">, chat: Chat, asked: Asked = { askedAt: null, said: null, answeredAt: null }): Scoring => {
	const said = asked.said;
	const numbers = said === null ? new Set<number>() : numbersIn(said);
	const right = said !== null && numbers.size === 1 && numbers.has(spec.answer);

	return {
		pollS: spec.poll_s,
		poll: (player, at) =>
			said !== null
				? Effect.succeed(answerScoring(spec, chat, asked))
				: Effect.map(chat, (lines) => {
						const question = lines.findIndex((line) => line.player === spec.asker && line.message === spec.question);

						if (question === -1) return answerScoring(spec, chat, asked);
						const askedAt = asked.askedAt || round(at, 1);
						const reply = lines.slice(question + 1).find((line) => line.player === player);

						return answerScoring(spec, chat, { askedAt, said: reply?.message ?? null, answeredAt: reply === undefined ? null : round(at, 1) });
					}),
		end: () => {
			if (said === null) return undefined;

			return right ? "done" : "answered";
		},
		fields: { done: right, time_to_done_s: right ? asked.answeredAt : null, bench: { asked_s: asked.askedAt, said, answer: spec.answer } },
	};
};

type Sample = readonly [at: number, count: number];

const peakRateScoring = (spec: Spec<"PeakRate">, samples: ReadonlyArray<Sample> = [[0.0, 0]]): Scoring => {
	const rate = peakRateOf(samples, spec.window_s);

	return {
		pollS: spec.poll_s,
		poll: (player, at) =>
			Effect.map(
				Effect.forEach(objectivesOf(spec.criteria), (objective) => readScore(player, objective)),
				(counts) => peakRateScoring(spec, [...samples, [round(at, 1), counts.reduce((total, count) => total + count, 0)]]),
			),
		end: () => undefined,
		fields: {
			done: false,
			time_to_done_s: null,
			rewards: { peak_rate: rate },
			bench: { total: samples.at(-1)?.[1] ?? 0, peak_rate_per_min: rate, samples: samples.map(([at, count]) => [at, count]) },
		},
	};
};

interface Progress {
	readonly doneAt: number | null;
	readonly held: number;
	readonly seen: Readonly<Record<string, number>>;
}

const goalAndBonusScoring = (spec: Spec<"GoalAndBonus">, progress: Progress = { doneAt: null, held: 0, seen: {} }): Scoring => ({
	pollS: spec.poll_s,
	poll: (player, at) =>
		Effect.gen(function* () {
			const doneAt = progress.doneAt ?? ((yield* countItem(player, spec.goal)) > 0 ? round(at, 1) : null);
			const held = yield* countItem(player, spec.bonus.item);

			return goalAndBonusScoring(spec, { doneAt, held, seen: yield* firstSeen(player, at, spec.milestones, progress.seen) });
		}),
	end: () => undefined,
	fields: { done: progress.doneAt !== null, time_to_done_s: progress.doneAt, milestones: progress.seen, rewards: { [spec.bonus.field]: progress.held }, bench: { [spec.bonus.field]: progress.held } },
});

const unscoredScoring = (spec: Spec<"Unscored">): Scoring => ({
	pollS: spec.poll_s,
	poll: () => Effect.succeed(unscoredScoring(spec)),
	end: () => undefined,
	fields: { done: false, time_to_done_s: null, bench: {} },
});

/** The score a verifier starts a run with. `chat` feeds the verifiers that read what players say. */
export const scoringOf = (spec: VerifierSpec, chat: Chat): Scoring =>
	Match.value(spec).pipe(
		Match.discriminatorsExhaustive("kind")({
			Advancement: (advancementSpec) => advancementScoring(advancementSpec),
			Holds: (holdsSpec) => holdsScoring(holdsSpec),
			Score: (scoreSpec) => scoreScoring(scoreSpec),
			Near: (nearSpec) => nearScoring(nearSpec),
			Answer: (answerSpec) => answerScoring(answerSpec, chat),
			PeakRate: (rateSpec) => peakRateScoring(rateSpec),
			GoalAndBonus: (bonusSpec) => goalAndBonusScoring(bonusSpec),
			Unscored: (unscoredSpec) => unscoredScoring(unscoredSpec),
			Milestones: (milestonesSpec) => milestoneScoring(milestonesSpec, chat),
		}),
	);

/** The score, and how far the player got from `start` on the ground plane, for runs that wander. */
export const travelled = (inner: Scoring, start: readonly [number, number], farthest = 0.0): Scoring => ({
	pollS: inner.pollS,
	poll: (player, at, position) => Effect.map(inner.poll(player, at, position), (next) => travelled(next, start, Math.max(farthest, Math.hypot(start[0] - position[0], start[1] - position[2])))),
	end: (at) => inner.end(at),
	fields: { milestones: {}, ...inner.fields, bench: { ...inner.fields.bench, max_distance_from_start: round(farthest, 1) } },
});

/** The score, with the run over at the player's first death: for a task whose kit or setup a respawn does not give back. */
export const oneLife = (inner: Scoring, died = false): Scoring => ({
	pollS: inner.pollS,
	poll: (player, at, position) =>
		Effect.flatMap(deathCount(player), (deaths) => (deaths > 0 ? Effect.succeed(oneLife(inner, true)) : Effect.map(inner.poll(player, at, position), (next) => oneLife(next, false)))),
	end: (at) => (died ? "died" : inner.end(at)),
	fields: inner.fields,
});

/** What a bench run is scored with: the task's verifier, ended at the first death on a one-life task, and the distance travelled. */
export const benchScoring = (spec: VerifierSpec, chat: Chat, start: readonly [number, number], oneLifeRun: boolean): Scoring =>
	travelled(oneLifeRun ? oneLife(scoringOf(spec, chat)) : scoringOf(spec, chat), start);
