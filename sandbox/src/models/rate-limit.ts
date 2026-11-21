import { type Static, Type } from "typebox";
import { abortableSleep, type Sleep } from "./wire.ts";
import { currentService } from "./service.ts";

/** What a model service answers when it has no capacity for the request now: rate limited (429) or overloaded (529). */
const REFUSED_FOR_NOW = [429, 529];

/**
 * Waits double from `firstWaitMs` up to `maxWaitMs` unless the service names one. The run is paused from a refusal until the last wait
 * of it ends, and a run paused for `maxPauseMs` in all is given up on.
 */
export const RateLimitPolicy = Type.Object({ firstWaitMs: Type.Number(), maxWaitMs: Type.Number(), maxPauseMs: Type.Number() });

export type RateLimitPolicy = Static<typeof RateLimitPolicy>;

export const RATE_LIMIT_POLICY: RateLimitPolicy = { firstWaitMs: 2_000, maxWaitMs: 60_000, maxPauseMs: 15 * 60_000 };

/** The most of an error answer's body a log line keeps, in characters. */
export const LOGGED_BODY_CHARS = 1024;

/** The headers that say why and for how long a service refused: `Retry-After` and every `x-ratelimit-*`. */
export const rateLimitHeaders = (headers: Headers): Record<string, string> => Object.fromEntries([...headers].filter(([name]) => name === "retry-after" || name.startsWith("x-ratelimit-")));

/** An answer that is an error, as the log keeps it: its status, its rate-limit headers and the start of its body. */
export type ErrorAnswer = { service: string; status: number; headers: Record<string, string>; body: string };

/** One refusal, and the wait the service asked for in `Retry-After`, null when it named none. */
export type Refusal = ErrorAnswer & { retryAfterMs: number | null };

export type RateLimitHooks = {
	/** The run is paused: no refusal was being waited out until now. */
	onPause: () => void;
	/** Before each wait of `waitMs`, after which the same request goes out again. */
	onWait: (refusal: Refusal & { waitMs: number }) => void;
	/** The last wait ended. `pausedMs` is the run's paused time so far, this pause included. */
	onResume: (pausedMs: number) => void;
	/** A 5xx answer other than 529, which the caller gets as it came. */
	onError: (answer: ErrorAnswer) => void;
	/** The run has been paused for `maxPauseMs` in all, whether or not the requests that paused it are still waiting: the pause does not end.
	 * `refusal` is the one whose wait reached the bound. */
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
 * it ends, even when its request was aborted. A wait that would take the run's paused time to `policy.maxPauseMs` waits only until then,
 * the refusal is returned as it came, and at the bound the run is given up on instead of resumed; after that every refusal is returned at
 * once. Waits recheck the monotonic deadline (`now`) after each timer wake; an abort ends a request's wait at once.
 */
export function rateLimitedFetch(send: typeof globalThis.fetch, hooks: RateLimitHooks, options: { policy?: RateLimitPolicy; now?: () => number; sleep?: Sleep } = {}): typeof globalThis.fetch {
	const { policy = RATE_LIMIT_POLICY, now: clock = () => performance.now(), sleep = abortableSleep } = options;
	let pausedBeforeMs = 0;
	/** The pause now, if any; `atBound` is the refusal whose wait reached the bound, so the pause ends the run rather than resumes it. */
	let pause: { from: number; until: number; atBound: Refusal | null } | null = null;
	let gaveUp = false;

	const sleepUntil = async (until: number, signal?: AbortSignal): Promise<void> => {
		for (let left = until - clock(); left > 0; left = until - clock()) await sleep(left, signal);
	};

	const endIfOver = (): void => {
		if (pause === null || clock() < pause.until) return;
		const { from, until, atBound } = pause;
		pausedBeforeMs += until - from;
		pause = null;

		if (atBound === null) {
			hooks.onResume(pausedBeforeMs);
		} else {
			gaveUp = true;
			hooks.onGiveUp(atBound);
		}
	};

	/** How long this refusal waits, and whether it is the last: the pause may not reach `policy.maxPauseMs` in all. */
	const hold = (refusal: Refusal, askedMs: number) => {
		const now = clock();
		const from = pause?.from ?? now;
		const latest = from + policy.maxPauseMs - pausedBeforeMs;
		const until = Math.min(now + askedMs, latest);
		const last = now + askedMs >= latest;

		if (pause === null) hooks.onPause();
		pause = { from, until: Math.max(pause?.until ?? now, until), atBound: pause?.atBound ?? (last ? refusal : null) };
		void sleepUntil(until).then(endIfOver);

		return { waitMs: Math.max(0, until - now), until, last };
	};

	const logged = (service: string, status: number, headers: Headers, copyText: Promise<string>): void => {
		void copyText.catch(() => "").then((text) => hooks.onError({ service, status, headers: rateLimitHeaders(headers), body: text.slice(0, LOGGED_BODY_CHARS) }));
	};

	const retried = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const service = currentService();

		for (let waits = 0; ; waits += 1) {
			const response = await send(input, init);

			if (gaveUp) return response;

			if (!REFUSED_FOR_NOW.includes(response.status)) {
				if (response.status >= 500) logged(service, response.status, response.headers, response.clone().text());

				return response;
			}

			const body = await response.arrayBuffer();

			const refusal: Refusal = {
				service,
				status: response.status,
				headers: rateLimitHeaders(response.headers),
				body: new TextDecoder().decode(body).slice(0, LOGGED_BODY_CHARS),
				retryAfterMs: retryAfterMs(response.headers),
			};

			const { waitMs, until, last } = hold(refusal, refusal.retryAfterMs ?? Math.min(policy.maxWaitMs, policy.firstWaitMs * 2 ** waits));
			hooks.onWait({ ...refusal, waitMs });
			await sleepUntil(until, init?.signal ?? undefined);

			if (last) return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
		}
	};

	return Object.assign(retried, { preconnect: send.preconnect });
}
