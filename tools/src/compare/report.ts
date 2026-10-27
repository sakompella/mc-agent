import { Console, Effect, FileSystem, Schema } from "effect";
import { Flag } from "effect/cli";
import { type Difference, show } from "./diff.ts";
import { type Judged, judge, type Known, KnownList, unused } from "./known.ts";

/** What one stage found over one root. */
export interface Findings {
	readonly root: string;
	readonly requests: number;
	readonly statuses: string;
	readonly differences: ReadonlyArray<Difference>;
}

export class Unlisted extends Schema.TaggedError<Unlisted>()("Unlisted", { count: Schema.Int }) {}

export const roots = Flag.String("roots").pipe(Flag.atLeast(1), Flag.withDescription("a logs directory to read runs from (programming-runs/, runs/, papercuts/, run-summaries/)"));

export const knownFile = Flag.String("known").pipe(
	Flag.withDefault(new URL("known.json", import.meta.url).pathname),
	Flag.withDescription("the differences accepted so far: run, path, reason and issue each"),
);

const line = (difference: Difference): string => `${difference.run}  ${difference.path}\n    old ${show(difference.old)}\n    new ${show(difference.new)}`;

const describe = (known: Known): string => `${known.run}  ${known.path ?? "(every path)"}  #${known.issue}: ${known.reason}`;

const print = (findings: Findings, judged: Judged) =>
	Console.log(
		[
			`${findings.root}: ${findings.requests} requests (old answered ${findings.statuses}), ${findings.differences.length} differences (${judged.listed.length} listed)`,
			...judged.unlisted.map(line),
		].join("\n"),
	);

/** Prints each root's unlisted differences and the `known.json` entries nothing matched; fails when any difference is unlisted. */
export const readKnown = (knownPath: string) => FileSystem.FileSystem.use((files) => files.readFileString(knownPath)).pipe(Effect.flatMap(Schema.decodeEffect(KnownList)));

export const conclude = (knownPath: string, all: ReadonlyArray<Findings>) =>
	Effect.gen(function* () {
		const known = yield* readKnown(knownPath);
		const judged = all.map((findings) => ({ findings, ...judge(known, findings.differences) }));
		yield* Effect.forEach(judged, ({ findings, ...verdict }) => print(findings, verdict));

		const idle = unused(
			known,
			all.flatMap((findings) => findings.differences),
		);

		yield* Console.log(idle.length === 0 ? "every known entry matched" : `known entries nothing matched:\n${idle.map(describe).join("\n")}`);
		const unlisted = judged.reduce((count, one) => count + one.unlisted.length, 0);

		return yield* unlisted === 0 ? Effect.void : Effect.fail(new Unlisted({ count: unlisted }));
	});
