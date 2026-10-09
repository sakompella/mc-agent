import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID, type Conversation, type EntryRecord, type Storage } from "@earendil-works/pi-durable";
import { type Clock, frameMeta, type Game, nextFrame } from "./bridge.ts";
import { EpisodeDoc, type EpisodeState, type Outcome } from "./episode.ts";
import { logLines, toJsonl } from "./log.ts";
import { createEpisodeExtension, DEFAULT_LOOP, type LoopConfig } from "./tools.ts";

const context = BACKGROUND_CONTEXT;
const REQUEST_ID = "episode";
/** How long after the deadline a model call may still be running before it is aborted. */
const ABORT_GRACE_MS = 4000;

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

/** Runs one episode as one durable conversation. Run it again on the same storage to resume after a crash. */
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
				// The model adapter turns a failed call into a `stop` step. A generation that still fails ends the episode.
				retry: { enabled: false },
			},
			onReport: (error) => options.onProgress?.(`report: ${String(error)}`),
		},
		context,
	);
	try {
		const existing = await harness.conversation(ROOT_CONVERSATION_ID, context);
		const firstFrame = await nextFrame(game, null, clock, 5000);
		if (firstFrame === null) throw new Error("the bridge has no frame");
		const episode = options.episode;
		if (existing === undefined && episode === undefined) throw new Error("no episode in this storage; give an objective");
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
		const state = await harness.snapshot(EpisodeDoc, root.id, context);
		if (state === undefined) throw new Error("episode document missing");

		const submission = await root.submit(
			{
				type: "input",
				requestId: REQUEST_ID,
				content: [
					{ type: "text", text: state.objective },
					{ type: "image", data: Buffer.from(firstFrame.png).toString("base64"), mimeType: "image/png" },
				],
			},
			context,
		);
		harness.resume();
		options.onProgress?.(existing === undefined ? "episode started" : "episode resumed");

		const abortTimer = setTimeout(() => void root.abort(context), Math.max(0, state.deadlineMs - clock.now()) + ABORT_GRACE_MS);
		const settled = await submission.wait(context).finally(() => clearTimeout(abortTimer));

		const final = await harness.snapshot(EpisodeDoc, root.id, context);
		if (final === undefined) throw new Error("episode document missing");
		const outcome: Outcome = final.outcome ?? (clock.now() >= final.deadlineMs ? "time" : "stopped");
		if (final.outcome === null) {
			await root.commit(async (tx) => {
				(await tx.doc(EpisodeDoc, root.id)).outcome = outcome;
			}, context);
		}
		if (settled.status === "unanswered") options.onProgress?.(`unanswered: ${settled.reason}`);
		const entries = await allEntries(root);
		mkdirSync(dirname(final.logPath), { recursive: true });
		writeFileSync(final.logPath, toJsonl(logLines(entries)));
		await game.sendInput({ release_all: true }).catch(() => undefined);
		return { outcome, state: { ...final, outcome }, entries };
	} finally {
		await harness.close(context);
	}
}
