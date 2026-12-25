import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Result, TaggedError } from "better-result";
import { Type, type Static } from "typebox";
import { systemClock } from "./bridge/clock.ts";
import { controlSessionId } from "./bridge/ids.ts";
import type { BashRecord } from "./bash.ts";
import { programmingBridgePort } from "./game.ts";
import { removeRunContainers, type RunLabel } from "./launcher.ts";
import { type Manifest, type RecordedManifest, writeManifest } from "./manifest.ts";
import { recordParser } from "./record-parser.ts";
import type { RunLayout } from "./runtime.ts";
import { runSteps, type StepFailure } from "./steps.ts";
import { endTornLine, openTraceFile, readTraceFile, spanId } from "./trace.ts";

/** What a run is started with that only the host knows: the bridge and the file its token is in, and the liveeval set when the evaluator started it. */
export const HostLaunch = Type.Object({ bridge: Type.Union([Type.Object({ url: Type.String(), tokenFile: Type.String() }), Type.Null()]), liveevalSet: Type.Union([Type.String(), Type.Null()]) });

export type HostLaunch = Static<typeof HostLaunch>;

/**
 * What finds a run's leftovers once its runtime died, in `control/host.json`, never mounted: the runtime's process (pid and start time, which tell it from a later process with the same pid),
 * the `lamo.run` label of its containers, the bridge's control session it took (null until it took one), and how it was launched.
 */
export const HostRecord = Type.Object({
	...HostLaunch.properties,
	pid: Type.Integer(),
	pidStart: Type.Union([Type.String(), Type.Null()]),
	containers: Type.String(),
	controlSession: Type.Union([Type.String(), Type.Null()]),
});

export type HostRecord = Static<typeof HostRecord>;

export class HostRecordInvalid extends TaggedError("HostRecordInvalid")<{ message: string }> {}

export const parseHostRecord = recordParser(HostRecord, HostRecordInvalid);

/** The start time of process `pid` in clock ticks since boot, from `/proc`, or null when there is no such process. */
export const processStart = (pid: number): string | null => {
	const stat = Result.try(() => readFileSync(`/proc/${pid}/stat`, "utf8")).unwrapOr(null);

	return stat === null ? null : (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null);
};

export const writeHostRecord = (path: string, record: HostRecord): void => {
	writeFileSync(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
};

/** How `reconcile` left a dead run: what became of its control session, the containers it removed, the bash commands and executions it marked interrupted, the manifest's status before, and the command that undoes what the run left in the game, whatever it played, if the evaluator started it. */
export type Reconciled = {
	fence: "released" | "not-held" | "no-session" | null;
	containers: string[];
	bash: number[];
	executions: string[];
	manifest: Manifest["status"] | null;
	restore: string | null;
	failures: StepFailure[];
};

/** The runtime is still alive: nothing of its run is touched. */
export type StillRunning = { running: number };

/** What `reconcile` needs that a test may answer itself: removing a run's containers (the launcher's `removeRunContainers`). */
export type ReconcileDeps = { removeContainers: (run: RunLabel) => Promise<Result<string[], { message: string }>> };

/**
 * Settles a run whose runtime died: ends its control session if it still holds the bridge, removes its containers, marks its open bash commands and executions and its `running` manifest
 * interrupted, and names the evaluator's restore. Each step runs whatever became of the others; each changes only what is left over, so a second call finds nothing to do. Nothing is resumed or replayed.
 */
export const reconcile = async (layout: RunLayout, deps: ReconcileDeps = { removeContainers: (run) => removeRunContainers(run) }): Promise<Result<Reconciled, StillRunning | { message: string }>> => {
	const raw = Result.try(() => readFileSync(layout.host, "utf8")).andThen(parseHostRecord);

	if (raw.isErr()) return Result.err({ message: `${layout.host} is missing or not a host record` });
	const host = raw.value;

	if (host.pidStart !== null && processStart(host.pid) === host.pidStart) return Result.err({ running: host.pid });
	const at = new Date().toISOString();

	const done: Reconciled = {
		fence: null,
		containers: [],
		bash: [],
		executions: [],
		manifest: null,
		restore: host.liveevalSet === null ? null : `bun run liveeval --set ${host.liveevalSet} restore`,
		failures: [],
	};

	done.failures = await runSteps([
		{
			name: "control session",
			run: async () => {
				const { bridge, controlSession } = host;

				if (bridge === null) return;

				if (controlSession === null) {
					done.fence = "no-session";

					return;
				}

				const port = programmingBridgePort({ baseUrl: bridge.url, token: readFileSync(bridge.tokenFile, "utf8").trim(), clock: systemClock });

				done.fence = (await port.releaseSession(controlSessionId(controlSession))).unwrap();
			},
		},
		{
			name: "containers",
			run: async () => {
				// SAFETY: the runtime wrote the label `runLabel` made.
				const removed = await deps.removeContainers(host.containers as RunLabel);

				if (removed.isErr()) throw new Error(removed.error.message);
				done.containers = removed.value;
			},
		},
		{
			name: "bash records",
			run: () => {
				if (!existsSync(layout.bash)) return;

				for (const file of readdirSync(layout.bash).filter((name) => name.endsWith(".json"))) {
					const path = join(layout.bash, file);
					// SAFETY: the main loop wrote each record as a BashRecord.
					const record: BashRecord = JSON.parse(readFileSync(path, "utf8"));

					if (record.end !== null) continue;
					writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...record, end: { at, status: { kind: "interrupted" }, tail: "", event: false, lastInFlight: null } } satisfies BashRecord)}\n`, {
						mode: 0o600,
					});
					renameSync(`${path}.tmp`, path);
					done.bash.push(record.id);
				}

				done.bash.sort((a, b) => a - b);
			},
		},
		{
			name: "executions",
			run: () => {
				if (!existsSync(layout.trace)) return;
				const lines = readTraceFile(layout.trace);
				const ended = new Set(lines.flatMap((line) => (line.kind === "execution" && line.execution !== null ? [line.execution] : [])));
				const open = new Map<string, { span: string; start: string }>();

				for (const line of lines)
					if (line.execution !== null && !ended.has(line.execution) && !open.has(line.execution)) open.set(line.execution, { span: line.parent ?? spanId(), start: line.start });

				if (open.size === 0) return;
				endTornLine(layout.trace);
				const trace = openTraceFile(layout.trace, layout.workspace).unwrap();

				try {
					for (const [execution, { span, start }] of open) {
						trace.write({ run: lines[0]?.run ?? "", execution, span, parent: null, kind: "execution", name: "execution", start, end: null, status: "interrupted", attrs: {} }).unwrap();
						done.executions.push(execution);
					}
				} finally {
					trace.close();
				}
			},
		},
		{
			name: "manifest",
			run: () => {
				// SAFETY: the runtime wrote the manifest, of this version or from before manifests had versions; the rewrite below keeps whichever it was.
				const manifest: RecordedManifest = JSON.parse(readFileSync(layout.manifest, "utf8"));

				done.manifest = manifest.status;

				if (manifest.status === "running") writeManifest(layout.manifest, { ...manifest, status: "interrupted", outcome: { interrupted: { reconciledAt: at } } });
			},
		},
	]);

	return Result.ok(done);
};
