import { basename, dirname, resolve } from "node:path";
import { Effect, FileSystem, Option, Schema } from "effect";
import { RunFailed } from "./world-backup.ts";
import { AGENT_FILES, SPEC } from "./run-files.ts";
import { readTrace } from "./code-metrics.ts";
import { traceUse } from "./programming-agent.ts";
import { PlayerState } from "./player-state.ts";
import { Segment } from "./run-record.ts";
import { type LoadedSpec, loadSpec } from "./run-spec.ts";

/** A spec that continues a stopped free play run: the run directory of its last segment, relative to the spec file. Everything else is that run's. */
export const ContinueSpec = Schema.Struct({ continue: Schema.String });

/** Below a segment's run directory, what a stop that may be continued keeps: `checkpoint.json` and the task world's dimensions in `world/`. */
export const CHECKPOINT_DIR = "checkpoint";

const CHECKPOINT = `${CHECKPOINT_DIR}/checkpoint.json`;

/**
 * Why the segment stopped, the play time of the run up to the stop and the spend of the segments before this one (its own is in its trace), where it stands among
 * the segments, and the player.
 */
export const Checkpoint = Schema.Struct({
	why: Schema.String,
	played_s: Schema.Number,
	spent_before_usd: Schema.Number,
	segment: Schema.NullOr(Segment),
	player: PlayerState,
});

export type Checkpoint = typeof Checkpoint.Type;

export const writeCheckpoint = (runDir: string, checkpoint: Checkpoint) =>
	Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(`${runDir}/${CHECKPOINT}`, `${JSON.stringify(Schema.encodeSync(Checkpoint)(checkpoint), null, 2)}\n`));

/** What the next segment of a run starts from. */
export interface Continuation {
	/** The last segment's run directory. */
	readonly from: string;
	/** The run's spec, as its first segment recorded it. */
	readonly spec: LoadedSpec;
	readonly checkpoint: Checkpoint;
	/** This segment's place. */
	readonly segment: Segment;
	/** The spend of every segment so far. */
	readonly spentUsd: number;
	/** The run's directory of the last segment's programming agent, whose workspace and conversation carry on. */
	readonly agentRun: string;
}

const failed = (reason: string) => new RunFailed({ reason });

/** The continuation `file` names, or none when it is an ordinary spec. `agentRuns` is the programming agent's runs root. */
export const continuationOf = (file: string, agentRuns: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const text = yield* fs.readFileString(file).pipe(Effect.mapError((error) => failed(`${file}: ${error.message}`)));
		const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(ContinueSpec))(text);

		if (Option.isNone(parsed)) return undefined;
		const from = resolve(dirname(file), parsed.value.continue);
		const spec = yield* Effect.fromResult(loadSpec(`${from}/${SPEC}`)).pipe(Effect.mapError((error) => failed(error.message)));

		if (spec.play.kind !== "free") return yield* failed(`${from} played ${spec.play.kind}: only free play runs continue`);
		const checkpointText = yield* fs.readFileString(`${from}/${CHECKPOINT}`).pipe(Effect.mapError(() => failed(`${from} kept no checkpoint: it ended done or on time, or before it started`)));
		const checkpoint = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Checkpoint))(checkpointText).pipe(Effect.mapError((error) => failed(`${from}/${CHECKPOINT}: ${error.message}`)));
		const agentRun = `${agentRuns}/${basename(from)}`;
		const trace = yield* readTrace(`${agentRun}/${AGENT_FILES.trace}`).pipe(Effect.orElseSucceed(() => []));
		const previous = basename(from);

		return {
			from,
			spec,
			checkpoint,
			segment: { index: (checkpoint.segment?.index ?? 0) + 1, first: checkpoint.segment?.first ?? previous, previous },
			spentUsd: checkpoint.spent_before_usd + (traceUse(trace).usage.cost_usd ?? 0),
			agentRun,
		} satisfies Continuation;
	});
