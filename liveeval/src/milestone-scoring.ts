import type { Rcon } from "@lamo/tools/rcon";
import { Effect, Match, Schema } from "effect";
import { round } from "@lamo/core/python-numbers";
import { type Chat, type ChatLine, numbersIn } from "./chat.ts";
import { type Position, type ReadFailure, readPosition, readScore } from "./replies.ts";
import type { Scoring } from "./scoring.ts";

/**
 * Statistics (`criteria`, as `scoreboard objectives add` takes them) summed and counted from the poll before the step's `after` was reached, or
 * from the start of the run for a step after none: met once the gain reaches `at_least`.
 */
const Stat = Schema.Struct({ kind: Schema.Literal("Stat"), criteria: Schema.Array(Schema.String), at_least: Schema.Int });

/** The block the player's feet are in, counted up from the block of the marker tagged `marker`: met from `at_least` to `at_most`, a null bound being none. */
const Level = Schema.Struct({ kind: Schema.Literal("Level"), marker: Schema.String, at_least: Schema.NullOr(Schema.Int), at_most: Schema.NullOr(Schema.Int) });

/** Met within `within` blocks of the marker tagged `marker`. */
const NearMarker = Schema.Struct({ kind: Schema.Literal("NearMarker"), marker: Schema.String, within: Schema.Number });

/** `asker` asks `question` in chat; met once the player's first chat line or whisper after it is in, and, unless `answer` is null, the only number it says is `answer`. */
const Reply = Schema.Struct({ kind: Schema.Literal("Reply"), asker: Schema.String, question: Schema.String, answer: Schema.NullOr(Schema.Int) });

export const Check = Schema.Union([Stat, Level, NearMarker, Reply]);

export type Check = typeof Check.Type;

/** A milestone: `check`, looked at only once the earlier step `after` is reached. A reached step stays reached. */
export const Step = Schema.Struct({ name: Schema.String, after: Schema.NullOr(Schema.String), check: Check });

export type Step = typeof Step.Type;

/**
 * Done once the step `goal` is reached. Each of `steps` records when it was first reached; the run ends at the goal, or as `answered` once the player's reply to a
 * `Reply` step's question is in without the goal.
 */
export const Milestones = Schema.Struct({ kind: Schema.Literal("Milestones"), poll_s: Schema.Number, goal: Schema.String, steps: Schema.Array(Step) });

export type Milestones = typeof Milestones.Type;

export const stat = (criteria: ReadonlyArray<string>, atLeast: number): Check => ({ kind: "Stat", criteria, at_least: atLeast });

export const level = (marker: string, atLeast: number | null, atMost: number | null): Check => ({ kind: "Level", marker, at_least: atLeast, at_most: atMost });

export const nearMarker = (marker: string, within: number): Check => ({ kind: "NearMarker", marker, within });

export const reply = (asker: string, question: string, answer: number | null): Check => ({ kind: "Reply", asker, question, answer });

export const step = (name: string, check: Check, after: string | null = null): Step => ({ name, after, check });

/** Steps each after the one before it. */
export const chain = (steps: ReadonlyArray<readonly [string, Check]>): Step[] => steps.map(([name, check], index) => step(name, check, steps[index - 1]?.[0] ?? null));

/** Steps whose goal is the last of them. */
export const milestones = (steps: ReadonlyArray<Step>): Milestones => ({ kind: "Milestones", poll_s: 1.0, goal: steps.at(-1)?.name ?? "", steps });

/** Summons the marker tagged `tag` at `~ ~ ~`, for a setup step. */
export const markerAt = (tag: string): string => `summon minecraft:marker ~ ~ ~ {Tags:["${tag}"]}`;

const markerSelector = (tag: string): string => `@e[type=minecraft:marker,tag=${tag},limit=1]`;

const objectiveOf = (stepIndex: number, criterionIndex: number): string => `bench_m${stepIndex}_${criterionIndex}`;

/** The objectives the `Stat` steps count in, each with its criterion. */
export const milestoneObjectives = (spec: Milestones): ReadonlyArray<readonly [string, string]> =>
	spec.steps.flatMap((each, index) => (each.check.kind === "Stat" ? each.check.criteria.map((criterion, c) => [objectiveOf(index, c), criterion] as const) : []));

/** What one poll read: each open `Stat` step's sum, the markers' places, and the player's reply to each question asked. */
export interface Seen {
	readonly at: number;
	readonly position: Position;
	readonly sums: Readonly<Record<string, number>>;
	readonly markers: Readonly<Record<string, Position>>;
	readonly replies: Readonly<Record<string, string>>;
}

export interface Progress {
	/** When each reached step was first reached. */
	readonly reached: Readonly<Record<string, number>>;
	/** What each step's statistics stood at when it opened. */
	readonly baselines: Readonly<Record<string, number>>;
	/** The last poll's reads. */
	readonly seen: Omit<Seen, "at" | "position">;
}

export const START: Progress = { reached: {}, baselines: {}, seen: { sums: {}, markers: {}, replies: {} } };

const within = (value: number, atLeast: number | null, atMost: number | null): boolean => (atLeast === null || value >= atLeast) && (atMost === null || value <= atMost);

const met = (check: Check, seen: Seen, baseline: number, sum: number): boolean =>
	Match.value(check).pipe(
		Match.discriminatorsExhaustive("kind")({
			Stat: (each) => sum - baseline >= each.at_least,
			Level: (each) => {
				const marker = seen.markers[each.marker];

				return marker !== undefined && within(Math.floor(seen.position[1]) - Math.floor(marker[1]), each.at_least, each.at_most);
			},
			NearMarker: (each) => {
				const marker = seen.markers[each.marker];
				const [x, y, z] = seen.position;

				return marker !== undefined && Math.hypot(x - marker[0], y - marker[1], z - marker[2]) <= each.within;
			},
			Reply: (each) => {
				const said = seen.replies[each.question];

				if (said === undefined) return false;
				const numbers = numbersIn(said);

				return each.answer === null || (numbers.size === 1 && numbers.has(each.answer));
			},
		}),
	);

/**
 * The progress after a poll that read `seen`. Steps are looked at in order, so a step can open and be reached in the poll its `after` is; a step's statistics
 * count from what the poll before it opened read.
 */
export const advance = (spec: Milestones, progress: Progress, seen: Seen): Progress => {
	const reached = { ...progress.reached };
	const baselines = { ...progress.baselines };

	for (const each of spec.steps) {
		if (each.name in reached || (each.after !== null && !(each.after in reached))) continue;
		const baseline = baselines[each.name] ?? (each.after === null ? 0 : (progress.seen.sums[each.name] ?? 0));

		baselines[each.name] = baseline;

		if (met(each.check, seen, baseline, seen.sums[each.name] ?? 0)) reached[each.name] = round(seen.at, 1);
	}

	return { reached, baselines, seen: { sums: { ...progress.seen.sums, ...seen.sums }, markers: seen.markers, replies: seen.replies } };
};

const sumOf = (player: string, index: number, check: Extract<Check, { readonly kind: "Stat" }>) =>
	Effect.map(
		Effect.forEach(check.criteria, (_, c) => readScore(player, objectiveOf(index, c))),
		(counts) => counts.reduce((total, count) => total + count, 0),
	);

const replyIn = (lines: ReadonlyArray<ChatLine>, check: Extract<Check, { readonly kind: "Reply" }>, player: string): string | undefined => {
	const question = lines.findIndex((line) => line.player === check.asker && line.message === check.question);

	if (question === -1) return undefined;

	return lines.slice(question + 1).find((line) => line.player === player)?.message;
};

/** Reads what the open steps need: the sums of their statistics, markers not yet found, and replies not yet in. */
const read = (spec: Milestones, progress: Progress, player: string, chat: Chat): Effect.Effect<Omit<Seen, "at" | "position">, ReadFailure, Rcon> =>
	Effect.gen(function* () {
		const sums: Record<string, number> = {};
		const markers = { ...progress.seen.markers };
		const replies = { ...progress.seen.replies };

		for (const [index, each] of spec.steps.entries()) {
			const { check } = each;

			if (each.name in progress.reached) continue;

			if (check.kind === "Stat") sums[each.name] = yield* sumOf(player, index, check);

			if ((check.kind === "Level" || check.kind === "NearMarker") && !(check.marker in markers)) markers[check.marker] = yield* readPosition(markerSelector(check.marker));

			if (check.kind === "Reply" && !(check.question in replies)) {
				const said = replyIn(yield* chat, check, player);

				if (said !== undefined) replies[check.question] = said;
			}
		}

		return { sums, markers, replies };
	});

/** The share of `steps` among the names in `reached`, a run's reward for progress beside `done`; 0 without steps. */
export const milestoneFraction = (steps: ReadonlyArray<{ readonly name: string }>, reached: Readonly<Record<string, number>>): number =>
	steps.length === 0 ? 0 : round(steps.filter((step) => step.name in reached).length / steps.length, 3);

/**
 * The score of a `Milestones` verifier. `milestone_fraction`, the share of the steps reached, is the dense reward beside `done`. `bench.said` is there only for a
 * task with a `Reply` step: readers take its absence for a task that asks no question.
 */
export const milestoneScoring = (spec: Milestones, chat: Chat, progress: Progress = START): Scoring => {
	const reached = Object.keys(progress.reached).length;
	const doneAt = progress.reached[spec.goal] ?? null;
	const said = Object.values(progress.seen.replies)[0] ?? null;
	const counts = { milestones_reached: reached, milestones_total: spec.steps.length };

	return {
		pollS: spec.poll_s,
		poll: (player, at, position) => Effect.map(read(spec, progress, player, chat), (seen) => milestoneScoring(spec, chat, advance(spec, progress, { ...seen, at, position }))),
		end: () => {
			if (doneAt !== null) return "done";

			return said === null ? undefined : "answered";
		},
		fields: {
			done: doneAt !== null,
			time_to_done_s: doneAt,
			milestones: progress.reached,
			rewards: { milestone_fraction: milestoneFraction(spec.steps, progress.reached) },
			bench: spec.steps.some((each) => each.check.kind === "Reply") ? { ...counts, said } : counts,
		},
	};
};
