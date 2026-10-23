import { abortableSleep, type Sleep } from "./policy/wire.ts";
import { currentService, noTrace, tenths, type Trace } from "./trace.ts";

/** What a model service answers when it has no capacity for the request now: rate limited (429) or overloaded (529). */
const REFUSED_FOR_NOW = [429, 529];

/**
 * Waits double from `firstWaitMs` up to `maxWaitMs` unless the service names one. The run is paused from a refusal until the last wait
 * of it ends, and a run paused for `maxPauseMs` in all is given up on.
 */
export type RateLimitPolicy = { firstWaitMs: number; maxWaitMs: number; maxPauseMs: number };

export const RATE_LIMIT_POLICY: RateLimitPolicy = { firstWaitMs: 2_000, maxWaitMs: 60_000, maxPauseMs: 15 * 60_000 };

/** One refusal, and the wait the service asked for in `Retry-After`, null when it named none. */
export type Refusal = { service: string; status: number; retryAfterMs: number | null };

export type RateLimitHooks = {
	/** The run is paused: no refusal was being waited out until now. */
	onPause: () => void;
	/** Before each wait of `waitMs`, after which the same request goes out again. */
	onWait: (refusal: Refusal & { waitMs: number }) => void;
	/** The last wait ended. `pausedMs` is the run's paused time so far, this pause included. */
	onResume: (pausedMs: number) => void;
	/** The refusal goes back to the caller as the answer: the run has been paused for `maxPauseMs`. */
	onGiveUp: (refusal: Refusal) => void;
};

/** The wait a `Retry-After` header asks for, in seconds or as an HTTP date, or null when there is none or it does not parse. */
export function retryAfterMs(headers: Headers, nowEpochMs: number = Date.now()): number | null {
	const raw = headers.get("retry-after");

	if (raw === null || raw.trim() === "") return null;
	const seconds = Number(raw);
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(raw) - nowEpochMs;

	return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/**
 * `send` with every 429 or 529 answer waited out and the same request sent again, so a refused model call still gets its reply. The wait
 * is the service's `Retry-After`, or else doubles under `policy`. Waits pause the run: a pause lasts until the last wait that started in
 * it ends, even when its request was aborted. A wait that would take the run's paused time past `policy.maxPauseMs` waits only until
 * then, and the refusal is returned as it came. Each wait is a `rate-limit` span on `trace`; an abort ends a request's wait at once.
 */
export function rateLimitedFetch(send: typeof globalThis.fetch, hooks: RateLimitHooks, options: { policy?: RateLimitPolicy; trace?: Trace; sleep?: Sleep } = {}): typeof globalThis.fetch {
	const { policy = RATE_LIMIT_POLICY, trace = noTrace, sleep = abortableSleep } = options;
	let pausedBeforeMs = 0;
	let pause: { from: number; until: number } | null = null;

	const resumeIfOver = (): void => {
		if (pause === null || trace.now() < pause.until) return;
		pausedBeforeMs += pause.until - pause.from;
		pause = null;
		hooks.onResume(pausedBeforeMs);
	};

	/** How long this refusal waits, and whether the run is given up on after it: the pause may not pass `policy.maxPauseMs` in all. */
	const hold = (askedMs: number): { waitMs: number; last: boolean } => {
		const now = trace.now();
		const from = pause?.from ?? now;
		const latest = from + policy.maxPauseMs - pausedBeforeMs;
		const until = Math.min(now + askedMs, latest);

		if (pause === null) hooks.onPause();
		pause = { from, until: Math.max(pause?.until ?? now, until) };
		void sleep(until - now).then(resumeIfOver);

		return { waitMs: Math.max(0, until - now), last: now + askedMs > latest };
	};

	const retried = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const service = currentService();

		for (let waits = 0; ; waits += 1) {
			const response = await send(input, init);

			if (!REFUSED_FOR_NOW.includes(response.status)) return response;
			const body = await response.arrayBuffer();
			const refusal: Refusal = { service, status: response.status, retryAfterMs: retryAfterMs(response.headers) };
			const { waitMs, last } = hold(refusal.retryAfterMs ?? Math.min(policy.maxWaitMs, policy.firstWaitMs * 2 ** waits));
			hooks.onWait({ ...refusal, waitMs });
			const at = trace.now();

			try {
				await sleep(waitMs, init?.signal ?? undefined);
			} finally {
				trace.write({ span: "rate-limit", at: tenths(at), ms: tenths(trace.now() - at), service, status: refusal.status, retry_after_ms: refusal.retryAfterMs });
			}

			if (last) {
				hooks.onGiveUp(refusal);

				return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
			}
		}
	};

	return Object.assign(retried, { preconnect: send.preconnect });
}
