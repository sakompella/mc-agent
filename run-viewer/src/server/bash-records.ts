import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fieldOf } from "@lamo/core/json";
import { pythonSlice } from "@lamo/core/python-text";
import { RecordUnreadable } from "@lamo/liveeval/run-records";
import { type BashStatus, parseRecordedBashRecord, type RecordedBashRecord } from "../../../sandbox/src/records.ts";
import type { Moment, ToolMoment } from "../wire.ts";
import { isoMs, readText } from "./python.ts";
import { isDirectory, isFile } from "./record-files.ts";

const LOG_CHARS = 200_000;

/** How a bash command ended, in the words the page shows; `interrupted` for one that never ended in a run that has. */
const bashStatus = (status: BashStatus): string => {
	switch (status.kind) {
		case "exited":
			return status.code > 128 && status.code <= 192 ? `exit ${status.code} (signal ${status.code - 128})` : `exit ${status.code}`;
		case "timed-out":
			return "timed out";
		case "run-ended":
			return "ended by the run's end";
		case "failed":
			return `failed: ${status.message}`;
		case "aborted":
		case "interrupted":
			return status.kind;
	}
};

export type BashMoment = Extract<Moment, { kind: "bash" }>;

const bashMoment = (record: RecordedBashRecord, savedWorkspace: string, finished: boolean): BashMoment => {
	const log = join(savedWorkspace, ".bash", `${record.id}.log`);
	const output = isFile(log) ? pythonSlice(readText(log) ?? "", -LOG_CHARS) : null;
	const { end } = record;

	return {
		kind: "bash",
		at: isoMs(record.startedAt),
		end: end === null ? null : isoMs(end.at),
		id: record.id,
		command: record.command,
		mode: record.mode,
		span: record.span,
		status: end === null ? (finished ? "interrupted" : null) : bashStatus(end.status),
		tail: end?.tail ?? null,
		output,
	};
};

/** The run's bash commands in id order; `finished` says the run has stopped, so a command with no end was interrupted. */
export const readBash = (dir: string, savedWorkspace: string, finished: boolean): ReadonlyArray<BashMoment> => {
	if (!isDirectory(dir)) return [];

	const found = readdirSync(dir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			const path = join(dir, name);
			const parsed = parseRecordedBashRecord(readText(path) ?? "");

			if (parsed.isErr()) throw new RecordUnreadable({ path, reason: parsed.error.message });

			return parsed.value;
		});

	return found.toSorted((a, b) => a.id - b.id).map((record) => bashMoment(record, savedWorkspace, finished));
};

/** Names on each `bash` call the command it started: the first unclaimed one with its command that started after the call. */
export const joinBash = (tools: ReadonlyArray<ToolMoment>, commands: ReadonlyArray<BashMoment>): ReadonlyMap<ToolMoment, number> => {
	const free = [...commands];
	const started = new Map<ToolMoment, number>();

	for (const tool of tools.filter((moment) => moment.name === "bash").toSorted((a, b) => a.at - b.at)) {
		const index = free.findIndex((command) => command.command === fieldOf(tool.args, "command") && command.at >= tool.at);
		const found = free[index];

		if (found !== undefined) {
			started.set(tool, found.id);
			free.splice(index, 1);
		}
	}

	return started;
};
