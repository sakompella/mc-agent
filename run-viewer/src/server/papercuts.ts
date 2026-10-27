import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Option, Predicate, Schema } from "effect";
import { isFields, type Json } from "@lamo/core/json";
import { contentLines } from "@lamo/core/lines";
import { pythonDumps } from "@lamo/core/python-json";
import { pythonStr, pythonStrip } from "@lamo/core/python-text";
import { parseRecordedPapercutLine } from "../../../sandbox/src/records.ts";
import { Decision, type Papercut } from "../wire.ts";
import { isoMs, readText } from "./python.ts";

/**
 * The papercut list: each run's reports (sandbox/README.md, "The papercut command") joined with the decisions made on them.
 * A report is named by a hash of its stamp. The decision log is append-only, and the latest line for a report is its decision; it lives outside every run's directory, so the agent never sees it (ADR-0042).
 */

type Report = Omit<Papercut, "decision">;

/** The first 12 hex digits of the sha256 of the stamp as compact JSON with sorted keys. */
export const reportId = (stamp: Json): string =>
	createHash("sha256")
		.update(pythonDumps(stamp, { sortKeys: true, compact: true }))
		.digest("hex")
		.slice(0, 12);

const lines = (path: string): ReadonlyArray<string> => contentLines(readText(path) ?? "");

/** The reports of one run, whose manifest says it started at `startedAt`. A line the parser refuses, like the half line a live writer leaves, is skipped. */
export const readReports = (runDir: string, run: string, startedAt: number): ReadonlyArray<Report> =>
	lines(join(runDir, "records", "papercut.jsonl")).flatMap((text) => {
		const parsed = parseRecordedPapercutLine(text);

		if (parsed.isErr()) return [];
		const { stamp, report } = parsed.value;
		const at = isoMs(stamp.at);

		return [
			{ id: reportId(stamp), run, at, offsetS: Math.max(0, (at - startedAt) / 1000), summary: report.summary, expected: report.expected, happened: report.happened, reproduce: report.reproduce },
		];
	});

const decodeDecision = Schema.decodeUnknownOption(Schema.fromJsonString(Decision));

const VERDICTS = Decision.fields.decision.literals;

const FIELDS = ["report", "decision", "reason", "evidence", "commit"] as const;

export class DecisionInvalid extends Schema.TaggedError<DecisionInvalid>()("DecisionInvalid", { reason: Schema.String }) {}

/** A decision from a request body: a known report, a verdict, a reason and evidence, and a commit exactly when it is fixed. */
export const parseDecision = (entry: Json, known: ReadonlySet<string>, now: Date): Decision | DecisionInvalid => {
	if (!isFields(entry)) return new DecisionInvalid({ reason: "a decision is an object" });
	const given = FIELDS.map((name) => entry[name] ?? (name === "commit" ? "" : null));
	const text = given.flatMap((value) => (Predicate.isString(value) ? [pythonStrip(value)] : []));

	if (text.length !== FIELDS.length) return new DecisionInvalid({ reason: "report, decision, reason, evidence and commit are text" });
	const [report = "", decision = "", reason = "", evidence = "", commit = ""] = text;
	const verdict = VERDICTS.find((one) => one === decision);

	if (!known.has(report)) return new DecisionInvalid({ reason: `no report ${pythonStr([report]).slice(1, -1)}` });

	if (verdict === undefined) return new DecisionInvalid({ reason: `decision is one of ${VERDICTS.join(", ")}` });

	if (reason === "") return new DecisionInvalid({ reason: "reason is needed" });

	if (evidence === "") return new DecisionInvalid({ reason: "evidence is needed" });

	if ((verdict === "fixed") !== (commit !== "")) return new DecisionInvalid({ reason: "a fixed report names its commit, and no other decision does" });

	return { report, decision: verdict, reason, evidence, commit: commit === "" ? null : commit, at: now.toISOString() };
};

export const decisionLog = (path: string) => ({
	/** The latest decision on each report; a line that is not a decision is skipped. */
	latest: (): ReadonlyMap<string, Decision> => new Map(lines(path).flatMap((line) => Option.toArray(decodeDecision(line)).map((decision) => [decision.report, decision] as const))),
	/** Adds a decision as a line, written as Python's `json.dumps` writes it. */
	append: (decision: Decision): void => {
		mkdirSync(dirname(path), { recursive: true });
		appendFileSync(path, `${pythonDumps({ ...decision })}\n`, { mode: 0o644 });
	},
});

export type DecisionLog = ReturnType<typeof decisionLog>;

/** Every report of `runs` with its decision, newest first. */
export const items = (reports: ReadonlyArray<Report>, log: DecisionLog): ReadonlyArray<Papercut> => {
	const decided = log.latest();

	return reports.toSorted((a, b) => b.at - a.at).map((report) => ({ ...report, decision: decided.get(report.id) ?? null }));
};
