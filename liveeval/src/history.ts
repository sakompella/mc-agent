import { fixed, general, median } from "@lamo/core/python-numbers";
import { byCodePoint } from "@lamo/core/python-text";
import { comparison, missingTeamSettings, type Description, type RunRecord } from "./run-record.ts";

const HEADER = ["task", "cap_s", "agent", "trial", "settings", "attempts", "failed", "valid", "completed", "rate", "median_completed_s", "best_s", "first", "last"];

const knownAgent = (record: RunRecord): string | null => record.agent.version || (record.agent.name === "human" ? "human" : null);

const unknownFields = (description: Description): ReadonlyArray<string> =>
	Object.entries({ server: description.server, client: description.client, agent: description.agent ?? {} }).flatMap(([section, fields]) =>
		Object.entries(fields).flatMap(([field, value]) => (value === null ? [`${section}.${field}`] : [])),
	);

const settingsShown = (agent: RunRecord["agent"]): string => {
	const frame = agent.source_frame_size;

	const switches = Object.entries(agent.switches)
		.toSorted(([left], [right]) => byCodePoint(left, right))
		.flatMap(([name, value]) => (value === false || value === null || value === 0 ? [] : [value === true ? name : `${name}=${general(value)}`]));

	const models = Object.entries(agent.models)
		.toSorted(([left], [right]) => byCodePoint(left, right))
		.map(([alias, model]) => `${alias}=${model}`);

	const parts = [frame === null ? "" : `${frame.width}x${frame.height}`, ...models, ...switches, ...agent.args].filter((part) => part !== "");

	return parts.join(" ") || "-";
};

const trialShown = (description: Description | undefined): string => {
	if (description === undefined) return "none";
	const missing = unknownFields(description);

	return missing.length === 0 ? (comparison(description) ?? "none") : `unknown: ${missing.map((path) => path.slice(path.lastIndexOf(".") + 1)).join(",")}`;
};

const minute = (stamp: string): string => stamp.slice(0, 16).replace("T", " ");

const width = (cell: string): number => [...cell].length;

const groupRow = (group: ReadonlyArray<RunRecord>): ReadonlyArray<string> => {
	const [first] = group;
	const last = group.at(-1);

	if (first === undefined || last === undefined) return [];
	const valid = group.flatMap((record) => (record.outcome === "scored" && record.validity.status === "ok" ? [record.verifier] : []));
	const times = valid.flatMap((verifier) => (verifier.time_to_done_s === null ? [] : [verifier.time_to_done_s]));

	return [
		first.task.version,
		general(first.task.cap_s),
		knownAgent(first) ?? "unknown",
		missingTeamSettings(first) ? "unknown: team" : trialShown(first.description),
		settingsShown(first.agent),
		String(group.length),
		String(group.filter((record) => record.outcome === "failed").length),
		String(valid.length),
		String(times.length),
		valid.length === 0 ? "-" : `${fixed((times.length / valid.length) * 100, 0)}%`,
		times.length === 0 ? "-" : general(median(times)),
		times.length === 0 ? "-" : general(Math.min(...times)),
		minute(first.trial.started_at),
		minute(last.trial.started_at),
	];
};

/**
 * A table of the task's attempts, one row per task version, agent version and trial description, in the order each first ran. `attempts` counts every record, `failed` those
 * that left no score, `valid` the scored runs whose validity is ok and `completed` the valid runs that reached the goal; the rate and times are over valid runs. A run whose agent
 * version or trial description is not known, in whole or in part, is a row of its own.
 */
export const history = (taskId: string, records: ReadonlyArray<RunRecord>): string => {
	const groups = new Map<string, RunRecord[]>();

	for (const record of records) {
		if (record.task.id !== taskId) continue;

		const key = JSON.stringify([
			record.task.version,
			knownAgent(record) ?? record.trial.run_id,
			missingTeamSettings(record) ? record.trial.run_id : (comparison(record.description) ?? record.trial.run_id),
		]);

		groups.set(key, [...(groups.get(key) ?? []), record]);
	}

	if (groups.size === 0) return `no run records of ${taskId}`;
	const rows = [HEADER, ...[...groups.values()].map(groupRow)];
	const widths = HEADER.map((_, column) => Math.max(...rows.map((row) => width(row[column] ?? ""))));

	return rows
		.map((row) =>
			row
				.map((cell, column) => cell + " ".repeat((widths[column] ?? 0) - width(cell)))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
};

/** Every task with run records and how many each has. */
export const tasks = (records: ReadonlyArray<RunRecord>): string => {
	const counts = new Map<string, number>();

	for (const record of records) counts.set(record.task.id, (counts.get(record.task.id) ?? 0) + 1);

	return (
		[...counts]
			.toSorted(([left], [right]) => byCodePoint(left, right))
			.map(([task, count]) => `${task}  ${count}`)
			.join("\n") || "no run records"
	);
};
