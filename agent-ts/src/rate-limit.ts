import { abortableSleep, type Sleep } from "./policy/wire.ts";
import { currentService, noTrace, tenths, type Trace } from "./trace.ts";

/** What a model service answers when it has no capacity for the request now: rate limited (429) or overloaded (529). */
const REFUSED_FOR_NOW = [429, 529];

/**
 * Waits double from `firstWaitMs` up to `maxWaitMs` unless the service names one. A service that refuses every request for longer than
 * `giveUpAfterMs` is given up on.
 */
export type RateLimitPolicy = { firstWaitMs: number; maxWaitMs: number; giveUpAfterMs: number };

/** Three minutes of refusals end a run: the evaluator does not score a rate-limited run, and playing on without a mind only adds noise. */
export const RATE_LIMIT_POLICY: RateLimitPolicy = { firstWaitMs: 2_000, maxWaitMs: 60_000, giveUpAfterMs: 180_000 };

/** One refusal. `limitedForMs` is how long the service has refused every request of this call's service, up to this one. */
export type Refusal = { service: string; status: number; retryAfterMs: number | null; limitedForMs: number };

export type RateLimitHooks = {
	/** Before each wait of `waitMs`, after which the same request goes out again. */
	onWait: (refusal: Refusal & { waitMs: number }) => void;
	/** The refusal goes back to the caller as the answer: the next wait would take the service past `giveUpAfterMs`. */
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
 * is the service's `Retry-After`, or else doubles under `policy`. When the call's service would then have been refused for longer than
 * `policy.giveUpAfterMs`, the refusal is returned as it came. Each wait is a `rate-limit` span on `trace`; an abort ends a wait at once.
 */
export function rateLimitedFetch(send: typeof globalThis.fetch, hooks: RateLimitHooks, options: { policy?: RateLimitPolicy; trace?: Trace; sleep?: Sleep } = {}): typeof globalThis.fetch {
	const { policy = RATE_LIMIT_POLICY, trace = noTrace, sleep = abortableSleep } = options;
	const refusedSince = new Map<string, number>();

	const retried = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const service = currentService();

		for (let waits = 0; ; waits += 1) {
			const response = await send(input, init);

			if (!REFUSED_FOR_NOW.includes(response.status)) {
				refusedSince.delete(service);

				return response;
			}

			const now = trace.now();
			const since = refusedSince.get(service) ?? now;
			refusedSince.set(service, since);
			const refusal: Refusal = { service, status: response.status, retryAfterMs: retryAfterMs(response.headers), limitedForMs: now - since };
			const waitMs = refusal.retryAfterMs ?? Math.min(policy.maxWaitMs, policy.firstWaitMs * 2 ** waits);

			if (refusal.limitedForMs + waitMs > policy.giveUpAfterMs) {
				hooks.onGiveUp(refusal);

				return response;
			}

			await response.body?.cancel();
			hooks.onWait({ ...refusal, waitMs });
			const at = trace.now();

			try {
				await sleep(waitMs, init?.signal ?? undefined);
			} finally {
				trace.write({ span: "rate-limit", at: tenths(at), ms: tenths(trace.now() - at), service, status: refusal.status, retry_after_ms: refusal.retryAfterMs });
			}
		}
	};

	return Object.assign(retried, { preconnect: send.preconnect });
}
