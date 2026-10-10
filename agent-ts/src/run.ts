import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, ROOT_CONVERSATION_ID, type Conversation, type Storage } from "@earendil-works/pi-durable";
import type { Clock, Game } from "./bridge.ts";
import { DEFAULT_LOOP, type LoopConfig } from "./config.ts";
import { EpisodeDoc, type EpisodeState, type Outcome } from "./episode.ts";
import { toJsonl } from "./log.ts";
import { NO_RECORDER, type Recorder } from "./runlog.ts";
import type { Brain, ModelSpec } from "./model.ts";
import type { Prompts } from "./prompt.ts";
import { watchSteering } from "./steer.ts";
import { createStepTask } from "./step.ts";

const context = BACKGROUND_CONTEXT;
const POLL_MS = 50;
/** Polls with no live task and an open episode before the harness starts a step itself. */
const IDLE_POLLS_BEFORE_RESTART = 3;
const BRIDGE_STATS_EVERY_MS = 10_000;

export type NewEpisode = { objective: string; seconds: number; maxSteps: number; logPath: string };

export type RunOptions = {
	storage: Storage;
	game: Game;
	clock: Clock;
	brain: Brain;
	model: ModelSpec;
	prompts: Prompts;
	loop?: LoopConfig;
	/** Required when the storage holds no episode yet. Ignored when it does: the stored episode resumes. */
	episode?: NewEpisode;
	/** A file the owner appends lines to while the episode runs. Each line is a steering message. */
	steerFile?: string;
	/** Where the run writes its frames, calls and events. Without one nothing but the step log is kept. */
	recorder?: Recorder;
	/** How often the bridge's /stats is sampled into the run log. Defaults to 10 s. */
	bridgeStatsEveryMs?: number;
	onProgress?: (line: string) => void;
};

export type RunResult = { outcome: Outcome; state: EpisodeState };

/**
 * Runs one episode as one durable conversation. Run it again on the same storage to resume after a crash.
 * The run only watches the episode document for an outcome and the clock for the deadline. The steps run as background tasks.
 */
export async function runEpisode(options: RunOptions): Promise<RunResult> {
	const { storage, game, clock } = options;
	const recorder = options.recorder ?? NO_RECORDER;
	const step = createStepTask({ game, clock, config: options.loop ?? DEFAULT_LOOP, brain: options.brain, model: options.model, prompts: options.prompts, recorder });
	const registry = createRegistry();
	registry.install(defineExtension({ name: "clef-episode", tasks: [step] }));
	const harness = await Harness.open(
		storage,
		{ models: createModels(), registry, now: () => clock.now(), onReport: (error) => options.onProgress?.(`report: ${String(error)}`) },
		context,
	);
	const stopWatching = new AbortController();
	try {
		const existing = await harness.conversation(ROOT_CONVERSATION_ID, context);
		const episode = options.episode;
		if (existing === undefined && episode === undefined) throw new Error("no episode in this storage; give an objective");
		const now = clock.now();
		const root: Conversation = await harness.root(context, {
			init: async (tx, id) => {
				if (episode === undefined) return;
				const doc = await tx.doc(EpisodeDoc, id);
				Object.assign(doc, {
					objective: episode.objective,
					logPath: episode.logPath,
					startedAtMs: now,
					deadlineMs: now + episode.seconds * 1000,
					maxSteps: episode.maxSteps,
				} satisfies Partial<EpisodeState>);
			},
		});
		const read = async (): Promise<EpisodeState> => {
			const state = await harness.snapshot(EpisodeDoc, root.id, context);
			if (state === undefined) throw new Error("episode document missing");
			return state;
		};
		const startStep = (state: EpisodeState) =>
			root.commit(async (tx) => {
				await tx.createTask(step, { round: state.round, afterFrameId: null, steer: [] }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
			}, context);
		const setOutcome = (outcome: Outcome) =>
			root.commit(async (tx) => {
				const doc = await tx.doc(EpisodeDoc, root.id);
				doc.outcome ??= outcome;
				doc.action = null;
			}, context);

		const started = await read();
		if (started.outcome === null) {
			if ((await harness.inspect(context)).tasks.length === 0) await startStep(started);
			harness.resume();
			recorder.begin(existing !== undefined);
			options.onProgress?.(existing === undefined ? "episode started" : "episode resumed");
			if (options.steerFile !== undefined) {
				void watchSteering({ root, step, game, file: options.steerFile, signal: stopWatching.signal, context, recorder, onError: (e) => options.onProgress?.(`steer: ${String(e)}`) });
			}
		}

		const sampling: Promise<void>[] = [];
		const sampleBridge = () => {
			const sample = game.stats;
			if (sample === undefined) return;
			sampling.push(
				sample
					.call(game)
					.then((stats) => recorder.bridgeStats({ stats }))
					.catch((error: Error) => recorder.bridgeStats({ error: `${error.name}: ${error.message}` })),
			);
		};
		let nextStatsAtMs = clock.now();
		let idlePolls = 0;
		for (let state = started; state.outcome === null; state = await read()) {
			if (clock.now() >= nextStatsAtMs) {
				nextStatsAtMs = clock.now() + (options.bridgeStatsEveryMs ?? BRIDGE_STATS_EVERY_MS);
				sampleBridge();
			}
			if (clock.now() >= state.deadlineMs) {
				await setOutcome("time");
				break;
			}
			const live = await harness.inspect(context);
			idlePolls = live.tasks.length === 0 ? idlePolls + 1 : 0;
			if (idlePolls >= IDLE_POLLS_BEFORE_RESTART) {
				idlePolls = 0;
				await startStep(state);
			}
			await Bun.sleep(POLL_MS);
		}

		stopWatching.abort();
		await root.abort(context, { background: true });
		const final = await read();
		const outcome: Outcome = final.outcome ?? "stopped";
		mkdirSync(dirname(final.logPath), { recursive: true });
		writeFileSync(final.logPath, toJsonl(final.lines));
		await game.sendInput({ release_all: true }).catch(() => undefined);
		sampleBridge();
		await Promise.all(sampling);
		recorder.end({ outcome, steps: final.step });
		return { outcome, state: { ...final, outcome } };
	} finally {
		stopWatching.abort();
		await harness.close(context);
	}
}
