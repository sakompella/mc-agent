import { Schema } from "effect";
import type { Difference } from "./diff.ts";

export const ANY_RUN = "*";

/** A difference between the old and the new code that someone decided to accept. `path` matches a difference's path or any path below it; an entry without one covers the whole run, which the listings then leave out. */
export class Known extends Schema.Class<Known>("Known")({
	run: Schema.String,
	path: Schema.optionalKey(Schema.String),
	reason: Schema.NonEmptyString,
	issue: Schema.Int.check(Schema.isGreaterThan(0)),
}) {
	covers(difference: Difference): boolean {
		const { path } = this;

		return (
			(this.run === ANY_RUN || this.run === difference.run) && (path === undefined || difference.path === path || difference.path.startsWith(`${path}/`) || difference.path.startsWith(`${path}[`))
		);
	}

	get wholeRun(): boolean {
		return this.path === undefined && this.run !== ANY_RUN;
	}
}

export const KnownList = Schema.fromJsonString(Schema.Array(Known));

export interface Judged {
	readonly unlisted: ReadonlyArray<Difference>;
	readonly listed: ReadonlyArray<Difference>;
}

/** The runs whose every difference is accepted: the listings are compared without them. */
export const wholeRuns = (known: ReadonlyArray<Known>): ReadonlySet<string> => new Set(known.flatMap((entry) => (entry.wholeRun ? [entry.run] : [])));

export const judge = (known: ReadonlyArray<Known>, differences: ReadonlyArray<Difference>): Judged => ({
	unlisted: differences.filter((difference) => !known.some((entry) => entry.covers(difference))),
	listed: differences.filter((difference) => known.some((entry) => entry.covers(difference))),
});

export const unused = (known: ReadonlyArray<Known>, differences: ReadonlyArray<Difference>): ReadonlyArray<Known> =>
	known.filter((entry) => !differences.some((difference) => entry.covers(difference)));
