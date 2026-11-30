import { Schema } from "effect";

/** Why the library's harvest, refine or hand-written add (ADR-0050) stopped. */
export class RefineFailed extends Schema.TaggedError<RefineFailed>()("RefineFailed", { reason: Schema.String }) {
	override get message(): string {
		return `refine: ${this.reason}`;
	}
}

export const failed = (reason: string): RefineFailed => new RefineFailed({ reason });
