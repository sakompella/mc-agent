import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { Context } from "@earendil-works/chord";
import type { Conversation, Task } from "@earendil-works/pi-durable";
import type { Game } from "./bridge.ts";
import { EpisodeDoc } from "./episode.ts";
import type { Recorder } from "./runlog.ts";
import type { StepInput } from "./step.ts";

const POLL_MS = 100;

/** Where the owner types: one line per message, appended with `echo "..." >> FILE`. */
export const steerFileOf = (storePath: string): string => `${storePath}.steer`;

export const sendSteer = (file: string, line: string): void => appendFileSync(file, `${line.replace(/\n/g, " ")}\n`);

const OBJECTIVE = /^objective:\s*/i;

/** What a line adds to the user text of the step it starts. */
export const ownerText = (line: string): string => (OBJECTIVE.test(line) ? `New objective from the owner: ${line.replace(OBJECTIVE, "")}` : `Message from the owner: ${line}`);

export type SteerWatch = {
	root: Conversation;
	// biome-ignore lint: the task type parameters do not matter here
	step: Task<StepInput, any, any, any>;
	game: Game;
	file: string;
	signal: AbortSignal;
	context: Context;
	recorder: Recorder;
	onError?: (error: unknown) => void;
};

/**
 * Turns the new lines of the steer file into one new step that sees them. The step replaces whatever is pending: the
 * running pulse (its keys are released), or a model call in flight (its reply will not be sent). The count of lines read
 * is committed with the new step, so reading the whole file again after a restart admits nothing twice.
 */
export async function watchSteering({ root, step, game, file, signal, context, recorder, onError }: SteerWatch): Promise<void> {
	let seen = 0;
	while (!signal.aborted) {
		try {
			const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").slice(0, -1);
			if (lines.length === seen) {
				await Bun.sleep(POLL_MS);
				continue;
			}
			seen = lines.length;
			const arrivedAtMs = Date.now();
			let replaced = false;
			await root.commit(async (tx) => {
				const doc = await tx.doc(EpisodeDoc, root.id);
				const fresh = lines.slice(doc.steersRead).map((line) => line.trim());
				doc.steersRead = lines.length;
				const said = fresh.filter((line) => line !== "");
				if (said.length === 0 || doc.outcome !== null) return;
				for (const line of said) if (OBJECTIVE.test(line)) doc.objective = line.replace(OBJECTIVE, "");
				doc.round += 1;
				doc.action = null;
				replaced = true;
				recorder.event("steer", { lines: said, round: doc.round });
				await tx.createTask(step, { round: doc.round, afterFrameId: null, steer: said.map((line) => ({ line, arrivedAtMs })) }, { ownership: { kind: "conversation" }, conversationId: root.id, background: true });
			}, context);
			if (replaced) await game.sendInput({ release_all: true }).catch(() => undefined);
		} catch (error) {
			onError?.(error);
		}
		await Bun.sleep(POLL_MS);
	}
}
