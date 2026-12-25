import { Result, TaggedError } from "better-result";
import { type Static, type TSchema, Type } from "typebox";
import { Compile, type Validator } from "typebox/compile";
import { Value } from "typebox/value";
import type { Json } from "./trace.ts";

/** The first place `value` breaks `schema`, as a reader can find it. */
const firstBreak = (schema: TSchema, value: Json): string => {
	const [first] = Value.Errors(schema, value);

	return `${first?.instancePath === "" ? "the record" : first?.instancePath} ${first?.message ?? "does not match"}`;
};

/** `JSON.parse` yields JSON, so the type is accurate; whether it has a record's shape is for its schema. */
const parsedJson = <E>(text: string, Invalid: new (args: { message: string }) => E): Result<Json, E> =>
	Result.try((): Json => JSON.parse(text)).mapError((): E => new Invalid({ message: `not JSON: ${text.slice(0, 80)}` }));

/** A parser of one record's JSON text: text that is not JSON, or JSON of another shape, is an `Invalid` error naming the first place the record breaks its schema. */
export const recordParser = <S extends TSchema, E>(schema: S, Invalid: new (args: { message: string }) => E): ((text: string) => Result<Static<S>, E>) => {
	/** Compiled at the first record, as a trace has 100,000 lines: interpreting the schema takes ten times as long as parsing the line. */
	let compiled: Validator<{}, S> | undefined;

	return (text) =>
		parsedJson(text, Invalid).andThen((value): Result<Static<S>, E> => {
			compiled ??= Compile(schema);

			return compiled.Check(value) ? Result.ok(value) : Result.err(new Invalid({ message: firstBreak(schema, value) }));
		});
};

/** The tag of the last revision with readers of the runs from before the REPL was removed. */
export const REPL_ERA_READERS = "repl-era-readers-final";

/** A record of a run from before the REPL was removed, which no reader here reads. */
export class RecordFromReplEra extends TaggedError("RecordFromReplEra")<{ message: string }> {}

/** A record that names a schema version this revision does not know. */
export class RecordVersionUnknown extends TaggedError("RecordVersionUnknown")<{ message: string }> {}

const Versioned = Type.Object({ schemaVersion: Type.Unknown() });

/**
 * A parser of a record whose kind names its schema version: a record of `version` is read against `current`, one without a version against `historical`,
 * unless it has the mark of a REPL-era record, `replEra`; any other version is refused.
 */
export const versionedRecordParser =
	<C extends TSchema, H extends TSchema, E>(kind: { name: string; version: number; current: C; historical: H; replEra?: TSchema; Invalid: new (args: { message: string }) => E }) =>
	(text: string): Result<Static<C> | Static<H>, E | RecordFromReplEra | RecordVersionUnknown> =>
		parsedJson(text, kind.Invalid).andThen((value): Result<Static<C> | Static<H>, E | RecordFromReplEra | RecordVersionUnknown> => {
			if (Value.Check(Versioned, value) && value.schemaVersion !== kind.version)
				return Result.err(new RecordVersionUnknown({ message: `${kind.name} schema version ${JSON.stringify(value.schemaVersion)} is not ${kind.version}` }));
			const versioned = Value.Check(Versioned, value);
			const schema = versioned ? kind.current : kind.historical;

			if (Value.Check(schema, value)) return Result.ok(value);

			if (!versioned && kind.replEra !== undefined && Value.Check(kind.replEra, value))
				return Result.err(new RecordFromReplEra({ message: `a ${kind.name} from before the REPL was removed; its readers are at tag ${REPL_ERA_READERS}` }));

			return Result.err(new kind.Invalid({ message: firstBreak(schema, value) }));
		});
