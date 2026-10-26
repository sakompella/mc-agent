import { join } from "node:path";
import { Effect, FileSystem, Predicate, Schema } from "effect";
import { parseJson, type RecordJson, RunRecord, SCHEMA_VERSION } from "./run-record.ts";

export const RECORD_FILE = "run.json";

export class RecordUnreadable extends Schema.TaggedError<RecordUnreadable>()("RecordUnreadable", { path: Schema.String, reason: Schema.String }) {
	override get message(): string {
		return `${this.path}: ${this.reason}`;
	}
}

/** Python's order of two strings: by code point. */
export const byText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const decodeRecord = Schema.decodeUnknownEffect(RunRecord);

const pythonRepr = (value: RecordJson | undefined): string => {
	if (value === undefined || value === null) return "None";

	if (Predicate.isString(value)) return `'${value}'`;

	return Predicate.isBoolean(value) ? (value ? "True" : "False") : String(value);
};

/** The run record at `path`. A record of a schema version this reader does not know is unreadable. */
export const readRecord = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const content = yield* fs.readFileString(path).pipe(Effect.mapError((error) => new RecordUnreadable({ path, reason: error.message })));
		const json = yield* Effect.try({ try: () => parseJson(content), catch: (error) => new RecordUnreadable({ path, reason: String(error) }) });
		const version = Predicate.isObject(json) && "schema_version" in json ? json["schema_version"] : undefined;

		if (version !== SCHEMA_VERSION) return yield* new RecordUnreadable({ path, reason: `schema_version ${pythonRepr(version)}, this reader knows ${SCHEMA_VERSION}` });

		return yield* decodeRecord(json).pipe(Effect.mapError((error) => new RecordUnreadable({ path, reason: error.message })));
	});

/** Every run record in the run directories below `runsDir`, oldest start first; none when there is no `runsDir`. */
export const recordsIn = (runsDir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (!(yield* fs.exists(runsDir).pipe(Effect.orElseSucceed(() => false)))) return [];

		const entries = yield* fs.readDirectory(runsDir).pipe(Effect.mapError((error) => new RecordUnreadable({ path: runsDir, reason: error.message })));
		const paths = yield* Effect.filter(entries.map((entry) => join(runsDir, entry, RECORD_FILE)), (path) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)));
		const records = yield* Effect.forEach(paths, readRecord);

		return records.toSorted((left, right) => byText(left.trial.started_at, right.trial.started_at));
	});
