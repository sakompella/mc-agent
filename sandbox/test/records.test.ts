import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { Result } from "better-result";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Json, parseBashRecord, parseHostRecord, parseManifest, parsePapercutLine, parsePauseLine, parseTraceLine } from "../src/records.ts";

/** The records of a run on the lamo_b set (live-161-c), and the rate-limit lines of another live run (r1-live-1792799034), since live-161-c hit no rate limit. */
const RUN = join(import.meta.dir, "fixtures", "recorded-run");

const read = (path: string): string => readFileSync(join(RUN, path), "utf8");

const lines = (path: string): string[] => read(path).split("\n").filter((line) => line !== "");

/** Each record parser, the tag of its error, and the records of the recorded run it reads: the lines of a JSONL file or a whole JSON file. */
const RECORDS: readonly { tag: string; parse: (text: string) => Result<unknown, { _tag: string; message: string }>; texts: readonly string[] }[] = [
	{ tag: "TraceLineInvalid", parse: parseTraceLine, texts: lines("control/trace.jsonl") },
	{ tag: "HostRecordInvalid", parse: parseHostRecord, texts: [read("control/host.json")] },
	{ tag: "ManifestInvalid", parse: parseManifest, texts: [read("records/manifest.json")] },
	{ tag: "BashRecordInvalid", parse: parseBashRecord, texts: readdirSync(join(RUN, "records", "bash")).map((name) => read(join("records", "bash", name))) },
	{ tag: "PapercutLineInvalid", parse: parsePapercutLine, texts: lines("records/papercut.jsonl") },
	{ tag: "PauseLineInvalid", parse: parsePauseLine, texts: lines("records/rate-limits.jsonl") },
];

for (const { tag, parse, texts } of RECORDS) {
	test(`every record of the recorded run that ${tag} guards parses`, () => {
		expect(texts.length).toBeGreaterThan(0);
		expect(texts.flatMap((text) => parse(text).match({ ok: () => [], err: (error) => [error.message] }))).toEqual([]);
	});

	test(`property: a half-written record is a ${tag}`, () => {
		hegel.test((tc) => {
			const text = tc.draw(gs.sampledFrom([...texts])).trimEnd();
			const cut = tc.draw(gs.integers({ minValue: 0, maxValue: text.length - 1 }));

			expect(parse(text.slice(0, cut)).match({ ok: () => "parsed", err: (error) => error._tag })).toBe(tag);
		});
	});

	test(`property: a record without one of its keys is a ${tag}`, () => {
		hegel.test((tc) => {
			const record: Record<string, Json> = JSON.parse(tc.draw(gs.sampledFrom([...texts])));
			const key = tc.draw(gs.sampledFrom(Object.keys(record)));
			const { [key]: _dropped, ...rest } = record;

			expect(parse(JSON.stringify(rest)).match({ ok: () => "parsed", err: (error) => error._tag })).toBe(tag);
		});
	});
}
