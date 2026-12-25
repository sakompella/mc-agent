import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { fieldOf } from "@lamo/core/json";
import { byCodePoint, pythonRepr } from "@lamo/core/python-text";
import { parseJson, RunRecord, SCHEMA_VERSION } from "./run-record.ts";
import { comparedDigest } from "./run-spec.ts";

export const RECORD_FILE = "run.json";

export class RecordUnreadable extends Schema.TaggedError<RecordUnreadable>()("RecordUnreadable", { path: Schema.String, reason: Schema.String }) {
	override get message(): string {
		return `${this.path}: ${this.reason}`;
	}
}

const decodeRecord = Schema.decodeUnknownEffect(RunRecord);

/** The run record at `path`, its spec digest as `comparedDigest` has it. A record of a schema version this reader does not know is unreadable. */
export const readRecord = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const content = yield* fs.readFileString(path).pipe(Effect.mapError((error) => new RecordUnreadable({ path, reason: error.message })));
		const json = yield* Effect.try({ try: () => parseJson(content), catch: (error) => new RecordUnreadable({ path, reason: String(error) }) });
		const version = fieldOf(json, "schema_version");

		if (version !== SCHEMA_VERSION) return yield* new RecordUnreadable({ path, reason: `schema_version ${pythonRepr(version)}, this reader knows ${SCHEMA_VERSION}` });

		const record = yield* decodeRecord(json).pipe(Effect.mapError((error) => new RecordUnreadable({ path, reason: error.message })));
		const { description, spec } = record;

		return description?.spec_digest === undefined || spec === undefined ? record : { ...record, description: { ...description, spec_digest: comparedDigest(description.spec_digest, spec) } };
	});

/** Every run record in the run directories below `runsDir`, oldest start first; none when there is no `runsDir`. */
export const recordsIn = (runsDir: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		if (!(yield* fs.exists(runsDir).pipe(Effect.orElseSucceed(() => false)))) return [];

		const entries = yield* fs.readDirectory(runsDir).pipe(Effect.mapError((error) => new RecordUnreadable({ path: runsDir, reason: error.message })));

		const paths = yield* Effect.filter(
			entries.map((entry) => join(runsDir, entry, RECORD_FILE)),
			(path) => fs.exists(path).pipe(Effect.orElseSucceed(() => false)),
		);

		const records = yield* Effect.forEach(paths, readRecord);

		return records.toSorted((left, right) => byCodePoint(left.trial.started_at, right.trial.started_at));
	});
