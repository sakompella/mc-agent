import { readFile } from "node:fs/promises";
import { appendFileSync } from "node:fs";
import type { Context } from "@earendil-works/chord";
import type { Conversation } from "@earendil-works/pi-durable";
import { frameMeta, type Game } from "./bridge.ts";
import { EpisodeDoc } from "./episode.ts";
import { steerEvent } from "./events.ts";

const POLL_MS = 100;

/** Where the owner types: one line per message, appended with `echo "..." >> FILE`. */
export const steerFileOf = (storePath: string): string => `${storePath}.steer`;

export const sendSteer = (file: string, line: string): void => appendFileSync(file, `${line.replace(/\n/g, " ")}\n`);

export type SteerWatch = { root: Conversation; game: Game; file: string; signal: AbortSignal; context: Context; onError?: (error: unknown) => void };

/**
 * Turns each new line of the steer file into a steering input with the newest frame attached. The input is accepted at
 * any time: placed after the current tool round when the model is working, or starting a run when it is idle. The request
 * id is the line number, so reading the whole file again after a restart admits nothing twice.
 */
export async function watchSteering({ root, game, file, signal, context, onError }: SteerWatch): Promise<void> {
	let handled = 0;
	while (!signal.aborted) {
		try {
			const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").slice(0, -1);
			for (; handled < lines.length && !signal.aborted; handled += 1) {
				const line = lines[handled]!.trim();
				if (line === "") continue;
				const frame = await game.newestFrame().catch(() => null);
				await root.submit({ type: "input", content: steerEvent(line, frame), whenBusy: "steer", requestId: `steer-${handled}` }, context);
				if (frame !== null) {
					await root.commit(async (tx) => {
						(await tx.doc(EpisodeDoc, root.id)).frame = frameMeta(frame);
					}, context);
				}
			}
		} catch (error) {
			onError?.(error);
		}
		await Bun.sleep(POLL_MS);
	}
}
