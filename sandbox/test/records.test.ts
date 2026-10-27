import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Result } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	BASH_RECORD_VERSION,
	type Json,
	REPL_ERA_READERS,
	MANIFEST_VERSION,
	PAPERCUT_LINE_VERSION,
	parseHostRecord,
	parsePauseLine,
	parseRecordedBashRecord,
	parseRecordedManifest,
	parseRecordedPapercutLine,
	parseTraceLine,
} from "../src/records.ts";

const FIXTURES = join(import.meta.dir, "fixtures");

/** The records of a run on the lamo_b set (live-161-c), and the rate-limit lines of another live run (r1-live-1792799034), since live-161-c hit no rate limit. */
const RUN = join(FIXTURES, "recorded-run");

/** Records of earlier runs since the REPL was removed, one of each shape the runtime wrote before records named their schema version. */
const HISTORICAL = join(FIXTURES, "historical-records");

/** Records of runs from before the REPL was removed. */
const REPL_ERA = join(FIXTURES, "repl-era-records");

const read = (path: string): string => readFileSync(path, "utf8");

const lines = (path: string): string[] =>
	read(path)
		.split("\n")
		.filter((line) => line !== "");

const files = (dir: string): string[] => readdirSync(dir).map((name) => read(join(dir, name)));

type Parser = (text: string) => Result<unknown, { _tag: string; message: string }>;

/** The schema version records of a kind name, and the recorded run's records of that kind, which have the shape this version writes, so naming the version makes them records of this version. */
type Versioned = { number: number; unversioned: readonly string[]; replEra: readonly string[]; broken: { path: string; change: (record: Record<string, Json>) => Record<string, Json> } };

/** Each record parser, the tag of its error, the records it reads (the recorded run's and earlier runs'), and its kind's schema version, if records of its kind have one. */
const RECORDS: readonly { tag: string; parse: Parser; texts: readonly string[]; version: Versioned | null }[] = [
	{ tag: "TraceLineInvalid", parse: parseTraceLine, texts: lines(join(RUN, "control", "trace.jsonl")), version: null },
	{ tag: "HostRecordInvalid", parse: parseHostRecord, texts: [read(join(RUN, "control", "host.json"))], version: null },
	{ tag: "PauseLineInvalid", parse: parsePauseLine, texts: lines(join(RUN, "records", "rate-limits.jsonl")), version: null },
	{
		tag: "ManifestInvalid",
		parse: parseRecordedManifest,
		texts: [read(join(RUN, "records", "manifest.json")), ...files(join(HISTORICAL, "manifests"))],
		version: {
			number: MANIFEST_VERSION,
			unversioned: [read(join(RUN, "records", "manifest.json"))],
			replEra: files(join(REPL_ERA, "manifests")),
			broken: { path: "/status", change: (record) => ({ ...record, status: "paused" }) },
		},
	},
	{
		tag: "BashRecordInvalid",
		parse: parseRecordedBashRecord,
		texts: [...files(join(RUN, "records", "bash")), ...files(join(HISTORICAL, "bash"))],
		version: { number: BASH_RECORD_VERSION, unversioned: files(join(RUN, "records", "bash")), replEra: [], broken: { path: "/mode", change: (record) => ({ ...record, mode: "later" }) } },
	},
	{
		tag: "PapercutLineInvalid",
		parse: parseRecordedPapercutLine,
		texts: [...lines(join(RUN, "records", "papercut.jsonl")), ...lines(join(HISTORICAL, "papercut.jsonl"))],
		version: {
			number: PAPERCUT_LINE_VERSION,
			unversioned: lines(join(RUN, "records", "papercut.jsonl")),
			replEra: lines(join(REPL_ERA, "papercut.jsonl")),
			broken: { path: "/claimed", change: (record) => ({ ...record, claimed: null }) },
		},
	},
];

const outcome = (parsed: Result<unknown, { _tag: string }>): string => parsed.match({ ok: () => "parsed", err: (error) => error._tag });

const object = (text: string): Record<string, Json> => JSON.parse(text);

for (const { tag, parse, texts, version } of RECORDS) {
	test(`every record that ${tag} guards, of the recorded run and of earlier runs, parses`, () => {
		expect(texts.length).toBeGreaterThan(0);
		expect(texts.flatMap((text) => parse(text).match({ ok: () => [], err: (error) => [error.message] }))).toEqual([]);
	});

	test(`property: a half-written record is a ${tag}`, () => {
		hegel.test((tc) => {
			const text = tc.draw(gs.sampledFrom([...texts])).trimEnd();
			const cut = tc.draw(gs.integers({ minValue: 0, maxValue: text.length - 1 }));

			expect(outcome(parse(text.slice(0, cut)))).toBe(tag);
		});
	});

	if (version === null) {
		test(`property: a record without one of its keys is a ${tag}`, () => {
			hegel.test((tc) => {
				const record = object(tc.draw(gs.sampledFrom([...texts])));
				const { [tc.draw(gs.sampledFrom(Object.keys(record)))]: _dropped, ...rest } = record;

				expect(outcome(parse(JSON.stringify(rest)))).toBe(tag);
			});
		});
		continue;
	}

	const current = version.unversioned.map((text) => object(JSON.stringify({ schemaVersion: version.number, ...object(text) })));

	test(`property: a record of version ${version.number} parses whole, and without one of its keys is a ${tag}, though an unversioned record may lack it`, () => {
		expect(current.length).toBeGreaterThan(0);
		hegel.test((tc) => {
			const record = tc.draw(gs.sampledFrom(current));
			const { [tc.draw(gs.sampledFrom(Object.keys(record).filter((key) => key !== "schemaVersion")))]: _dropped, ...rest } = record;

			expect(outcome(parse(JSON.stringify(record)))).toBe("parsed");
			expect(outcome(parse(JSON.stringify(rest)))).toBe(tag);
		});
	});

	test(`property: a ${tag.replace("Invalid", "")} that names any other version is RecordVersionUnknown`, () => {
		hegel.test((tc) => {
			const other = tc.draw(
				gs.oneOf<Json>(
					gs.integers().filter((n) => n !== version.number),
					gs.text(),
					gs.just(null),
				),
			);

			expect(outcome(parse(JSON.stringify({ ...tc.draw(gs.sampledFrom(current)), schemaVersion: other })))).toBe("RecordVersionUnknown");
		});
	});

	test(`a broken record without a version is a ${tag} naming where it breaks, of this version too`, () => {
		const unversioned = object(version.unversioned[0] ?? "");

		for (const record of [unversioned, { schemaVersion: version.number, ...unversioned }])
			expect(parse(JSON.stringify(version.broken.change(record))).match({ ok: () => "parsed", err: (error) => `${error._tag} ${error.message}` })).toStartWith(`${tag} ${version.broken.path} `);
	});

	if (version.replEra.length > 0)
		test(`a ${tag.replace("Invalid", "")} from before the REPL was removed is RecordFromReplEra, naming the tag that reads it`, () => {
			for (const text of version.replEra)
				expect(parse(text).match({ ok: () => "parsed", err: (error) => `${error._tag} ${error.message}` })).toMatch(new RegExp(`^RecordFromReplEra .*${REPL_ERA_READERS}$`));
		});
}
