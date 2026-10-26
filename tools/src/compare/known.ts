import { Schema } from "effect";
import type { Difference } from "./diff.ts";

export const ANY_RUN = "*";

/** A difference between the old and the new code that someone decided to accept. `path` matches a difference's path or any path below it. */
export class Known extends Schema.Class<Known>("Known")({
	run: Schema.String,
	path: Schema.String,
	reason: Schema.NonEmptyString,
	issue: Schema.Int.check(Schema.isGreaterThan(0)),
}) {
	covers(difference: Difference): boolean {
		return (this.run === ANY_RUN || this.run === difference.run) && (difference.path === this.path || difference.path.startsWith(`${this.path}/`) || difference.path.startsWith(`${this.path}[`));
	}
}

export const KnownList = Schema.fromJsonString(Schema.Array(Known));

export interface Judged {
	readonly unlisted: ReadonlyArray<Difference>;
	readonly listed: ReadonlyArray<Difference>;
}

export const judge = (known: ReadonlyArray<Known>, differences: ReadonlyArray<Difference>): Judged => ({
	unlisted: differences.filter((difference) => !known.some((entry) => entry.covers(difference))),
	listed: differences.filter((difference) => known.some((entry) => entry.covers(difference))),
});

export const unused = (known: ReadonlyArray<Known>, differences: ReadonlyArray<Difference>): ReadonlyArray<Known> =>
	known.filter((entry) => !differences.some((difference) => entry.covers(difference)));
