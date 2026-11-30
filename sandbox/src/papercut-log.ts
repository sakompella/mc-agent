import { appendFileSync } from "node:fs";
import { TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import type { BrokerOptions } from "./broker.ts";
import { sdkVersion } from "./manifest.ts";
import { recordParser, versionedRecordParser } from "./record-parser.ts";

export const PAPERCUT_LINE_VERSION = 1;

const PapercutStamp = Type.Object({
	run: Type.String(),
	execution: Type.String(),
	span: Type.String(),
	phase: Type.Union([Type.Literal("play"), Type.Literal("post-run")]),
	sdk: Type.String(),
	at: Type.String(),
});

const PapercutFields = {
	stamp: PapercutStamp,
	claimed: Type.Object({ parent: Type.Union([Type.String(), Type.Null()]) }),
	report: Type.Object({ summary: Type.String(), expected: Type.String(), happened: Type.String(), reproduce: Type.Union([Type.String(), Type.Null()]) }),
};

/** A line of the run's papercut log: the stamp the host made (run, execution, span, phase, SDK version, time) apart from the parent the execution claimed, and the report. */
export const PapercutLine = Type.Object({ schemaVersion: Type.Literal(PAPERCUT_LINE_VERSION), ...PapercutFields });

export type PapercutLine = Static<typeof PapercutLine>;

/** A papercut line from before lines had versions, after the REPL was removed: its stamp may lack the phase. */
export const HistoricalPapercutLine = Type.Object({ ...PapercutFields, stamp: Type.Object({ ...PapercutStamp.properties, phase: Type.Optional(PapercutStamp.properties.phase) }) });

export type HistoricalPapercutLine = Static<typeof HistoricalPapercutLine>;

export type RecordedPapercutLine = PapercutLine | HistoricalPapercutLine;

export class PapercutLineInvalid extends TaggedError("PapercutLineInvalid")<{ message: string }> {}

export const parsePapercutLine = recordParser(PapercutLine, PapercutLineInvalid);

/** A papercut line of any run since the REPL was removed. A REPL-era line is one flat object, without `stamp`. */
export const parseRecordedPapercutLine = versionedRecordParser({
	name: "papercut line",
	version: PAPERCUT_LINE_VERSION,
	current: PapercutLine,
	historical: HistoricalPapercutLine,
	replEra: Type.Object({ stamp: Type.Optional(Type.Never()) }),
	Invalid: PapercutLineInvalid,
});

/** Appends each report to the run's papercut log at `path`, in the records, which nothing in the sandbox can read. */
export const papercutLog =
	(path: string, run: string): BrokerOptions["papercut"] =>
	(report, stamp, claimed) =>
		appendFileSync(
			path,
			`${JSON.stringify({ schemaVersion: PAPERCUT_LINE_VERSION, stamp: { run, ...stamp, sdk: sdkVersion(), at: new Date().toISOString() }, claimed, report: { ...report, reproduce: report.reproduce ?? null } } satisfies PapercutLine)}\n`,
			{ mode: 0o600 },
		);
