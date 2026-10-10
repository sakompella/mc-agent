import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InputBody } from "./controls.ts";

export const BRIDGE_URL = "http://127.0.0.1:8766";
export const REPO_ROOT = join(import.meta.dir, "..", "..");
export const TOKEN_FILE = join(REPO_ROOT, "run", "bridge-token");
const FRAME_QUERY = "format=png&width=640&height=360";

/** What survives a restart: the PNG stays out of the documents. Times are wall clock so another process can read them. */
export type FrameMeta = {
	id: number;
	/** X-Age-Ms: how old the frame was when the bridge answered. */
	ageMsAtFetch: number;
	fetchedAtMs: number;
};
export type Frame = FrameMeta & { png: Uint8Array };

export const frameMeta = ({ id, ageMsAtFetch, fetchedAtMs }: FrameMeta): FrameMeta => ({ id, ageMsAtFetch, fetchedAtMs });

export function frameFromResponse(headers: Headers, body: Uint8Array, nowMs: number): Frame {
	const rawId = headers.get("X-Frame-Id");
	const rawAge = headers.get("X-Age-Ms");
	const id = rawId === null ? Number.NaN : Number(rawId);
	const age = rawAge === null ? Number.NaN : Number(rawAge);
	if (!Number.isInteger(id) || !Number.isFinite(age)) throw new Error("bridge frame without X-Frame-Id or X-Age-Ms");
	return { id, png: body, ageMsAtFetch: age, fetchedAtMs: nowMs };
}

/** The two things the loop needs from the hidden client. Tests replace it. */
export interface Game {
	newestFrame(): Promise<Frame | null>;
	sendInput(body: InputBody | { release_all: true }): Promise<void>;
	/** The bridge's own counters (`GET /stats`), for the run log. Games without any leave it out. */
	stats?(): Promise<Record<string, unknown>>;
}

export class Bridge implements Game {
	private readonly auth: Record<string, string>;
	constructor(
		private readonly url = BRIDGE_URL,
		token = readFileSync(TOKEN_FILE, "utf8").trim(),
	) {
		this.auth = { Authorization: `Bearer ${token}` };
	}

	/** null while the bridge has no frame yet (503) or is busy (429). */
	async newestFrame(): Promise<Frame | null> {
		const response = await fetch(`${this.url}/frame?${FRAME_QUERY}`, { headers: this.auth, signal: AbortSignal.timeout(5000) });
		if (response.status === 429 || response.status === 503) return null;
		if (!response.ok) throw new Error(`bridge /frame ${response.status}`);
		return frameFromResponse(response.headers, new Uint8Array(await response.arrayBuffer()), Date.now());
	}

	async stats(): Promise<Record<string, unknown>> {
		const response = await fetch(`${this.url}/stats`, { headers: this.auth, signal: AbortSignal.timeout(5000) });
		if (!response.ok) throw new Error(`bridge /stats ${response.status}`);
		return (await response.json()) as Record<string, unknown>;
	}

	async sendInput(body: InputBody): Promise<void> {
		const response = await fetch(`${this.url}/input`, {
			method: "POST",
			headers: { ...this.auth, "Content-Type": "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(5000),
		});
		if (!response.ok) throw new Error(`bridge /input ${response.status}`);
		await response.arrayBuffer();
	}
}

export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export const systemClock: Clock = { now: () => Date.now(), sleep: (ms) => Bun.sleep(ms) };

const NEW_FRAME_POLL_MS = 20;

/** The first frame whose id differs from `afterId`, so the model never sees the same frame twice. Null on timeout. */
export async function nextFrame(game: Game, afterId: number | null, clock: Clock, timeoutMs: number): Promise<Frame | null> {
	const deadline = clock.now() + timeoutMs;
	for (;;) {
		const frame = await game.newestFrame();
		if (frame !== null && frame.id !== afterId) return frame;
		if (clock.now() >= deadline) return null;
		await clock.sleep(NEW_FRAME_POLL_MS);
	}
}
