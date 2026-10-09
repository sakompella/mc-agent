import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type Conversation, type EntryRecord, type Storage } from "@earendil-works/pi-durable";
import { type Clock, frameMeta, type Game, nextFrame } from "./bridge.ts";
import { EpisodeDoc, type EpisodeState, type Outcome } from "./episode.ts";
import { nudgeText } from "./events.ts";
import { logLines, toJsonl } from "./log.ts";
import { watchSteering } from "./steer.ts";
import { createEpisodeExtension, DEFAULT_LOOP, type LoopConfig } from "./tools.ts";

const context = BACKGROUND_CONTEXT;
const REQUEST_ID = "episode";
const POLL_MS = 50;
/** How long the end of an episode waits for the tool call that ended it. */
const TOOL_ROUND_GRACE_MS = 3000;
/** Polls with no live work and no queued input before the harness wakes the model itself. */
const IDLE_POLLS_BEFORE_NUDGE = 3;

export type NewEpisode = { objective: string; seconds: number; maxSteps: number; logPath: string };

export type RunOptions = {
	storage: Storage;
	models: Models;
	model: { provider: string; modelId: string };
	thinkingLevel: "low" | "medium" | "high";
	game: Game;
	clock: Clock;
	loop?: LoopConfig;
	/** Required when the storage holds no episode yet. Ignored when it does: the stored episode resumes. */
	episode?: NewEpisode;
	/** A file the owner appends lines to while the episode runs. Each line is a steering message. */
	steerFile?: string;
	onProgress?: (line: string) => void;
};

export type RunResult = { outcome: Outcome; state: EpisodeState; entries: EntryRecord[] };

async function allEntries(conversation: Conversation): Promise<EntryRecord[]> {
	const found: EntryRecord[] = [];
	let cursor;
	do {
		const page = await conversation.entries({ order: "ascending" }, 200, cursor, context);
		found.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return found;
}

/** `done` and the step cap set the outcome inside a tool call. Let that call write its result before everything is aborted. */
const finishToolRound = (root: Conversation): Promise<unknown> =>
	Promise.race([root.waitForIdle(context), Bun.sleep(TOOL_ROUND_GRACE_MS)]);

/**
 * Runs one episode as one durable conversation. Run it again on the same storage to resume after a crash.
 * The run does not wait on the model: it watches the episode document for an outcome and the clock for the deadline.
 */
export async function runEpisode(options: RunOptions): Promise<RunResult> {
	const { storage, models, game, clock } = options;
	const loop = options.loop ?? DEFAULT_LOOP;
	const registry = createRegistry();
	registry.install(createEpisodeExtension({ game, clock, config: loop }));
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			now: () => clock.now(),
			settings: {
				toolExecution: "sequential",
				steeringMode: "all",
				followUpMode: "all",
				stream: { timeoutMs: 20_000, maxRetries: 1 },
				retry: { maxRetries: 8, baseDelayMs: 300, maxAgentDelayMs: 2000 },
			},
			onReport: (error) => options.onProgress?.(`report: ${String(error)}`),
		},
		context,
	);
	const stopWatching = new AbortController();
	try {
		const existing = await harness.conversation(ROOT_CONVERSATION_ID, context);
		const episode = options.episode;
		if (existing === undefined && episode === undefined) throw new Error("no episode in this storage; give an objective");
		const firstFrame = await nextFrame(game, null, clock, 5000);
		if (firstFrame === null) throw new Error("the bridge has no frame");
		const now = clock.now();
		const root = await harness.root(context, {
			agent: { model: options.model, thinkingLevel: options.thinkingLevel },
			init: async (tx, id) => {
				if (episode === undefined) return;
				const doc = await tx.doc(EpisodeDoc, id);
				Object.assign(doc, {
					objective: episode.objective,
					logPath: episode.logPath,
					startedAtMs: now,
					deadlineMs: now + episode.seconds * 1000,
					maxSteps: episode.maxSteps,
					frame: frameMeta(firstFrame),
				} satisfies Partial<EpisodeState>);
			},
		});
		const read = async (): Promise<EpisodeState> => {
			const state = await harness.snapshot(EpisodeDoc, root.id, context);
			if (state === undefined) throw new Error("episode document missing");
			return state;
		};
		const setOutcome = (outcome: Outcome) =>
			root.commit(async (tx) => {
				const doc = await tx.doc(EpisodeDoc, root.id);
				doc.outcome ??= outcome;
				doc.action = null;
			}, context);

		const started = await read();
		if (started.outcome === null) {
			await root.submit(
				{
					type: "input",
					requestId: REQUEST_ID,
					content: [
						{ type: "text", text: `Objective: ${started.objective}` },
						{ type: "image", data: Buffer.from(firstFrame.png).toString("base64"), mimeType: "image/png" },
					],
				},
				context,
			);
			harness.resume();
			options.onProgress?.(existing === undefined ? "episode started" : "episode resumed");
			if (options.steerFile !== undefined) {
				void watchSteering({ root, game, file: options.steerFile, signal: stopWatching.signal, context, onError: (e) => options.onProgress?.(`steer: ${String(e)}`) });
			}
		}

		let idlePolls = 0;
		let timedOut = false;
		for (let state = started; state.outcome === null; state = await read()) {
			if (clock.now() >= state.deadlineMs) {
				timedOut = true;
				await setOutcome("time");
				break;
			}
			const live = await harness.inspect(context);
			idlePolls = live.tasks.length === 0 && live.submissions.length === 0 ? idlePolls + 1 : 0;
			if (idlePolls >= IDLE_POLLS_BEFORE_NUDGE) {
				idlePolls = 0;
				await root.submit({ type: "input", content: nudgeText, requestId: `nudge-${state.nudges}` }, context);
				await root.commit(async (tx) => {
					(await tx.doc(EpisodeDoc, root.id)).nudges = state.nudges + 1;
				}, context);
			}
			await Bun.sleep(POLL_MS);
		}

		stopWatching.abort();
		if (!timedOut) await finishToolRound(root);
		await root.abort(context, { background: true });
		const final = await read();
		const outcome: Outcome = final.outcome ?? "stopped";
		const entries = await allEntries(root);
		mkdirSync(dirname(final.logPath), { recursive: true });
		writeFileSync(final.logPath, toJsonl(logLines(entries)));
		await game.sendInput({ release_all: true }).catch(() => undefined);
		return { outcome, state: { ...final, outcome }, entries };
	} finally {
		stopWatching.abort();
		await harness.close(context);
	}
}
