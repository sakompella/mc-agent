import { Result } from "better-result";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";

/** A parser of one record's JSON text: text that is not JSON, or JSON of another shape, is an `Invalid` error naming the first place the record breaks its schema. */
export const recordParser =
	<S extends TSchema, E>(schema: S, Invalid: new (args: { message: string }) => E) =>
	(text: string): Result<Static<S>, E> => {
		const parsed = Result.try(() => JSON.parse(text));

		if (parsed.isErr()) return Result.err(new Invalid({ message: `not JSON: ${text.slice(0, 80)}` }));

		if (Value.Check(schema, parsed.value)) return Result.ok(parsed.value);
		const [first] = Value.Errors(schema, parsed.value);

		return Result.err(new Invalid({ message: `${first?.instancePath === "" ? "the record" : first?.instancePath} ${first?.message ?? "does not match"}` }));
	};
