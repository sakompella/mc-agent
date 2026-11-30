import { Effect, Schema } from "effect";

/** A command line `liveeval` cannot act on; it prints the reason and exits 1. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", { reason: Schema.String }) {
	override get message(): string {
		return this.reason;
	}
}

export const usage = (reason: string) => Effect.fail(new UsageError({ reason }));
