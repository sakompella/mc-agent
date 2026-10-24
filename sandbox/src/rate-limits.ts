import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { RATE_LIMIT_POLICY, type RateLimitPolicy, type Refusal, rateLimitedFetch } from "../../agent-ts/src/rate-limit.ts";
import { inModelCall, noTrace } from "../../agent-ts/src/trace.ts";

/** A line of the run's `rate-limits.jsonl`: the lines of these kinds in the controller agent's `events.jsonl`, which the evaluator follows (`liveeval/pause.py`). */
export type PauseLine =
	| { kind: "rate-limit-wait"; service: string; status: number; wait_ms: number; retry_after_ms: number | null }
	| { kind: "rate-limit-resume"; paused_ms: number }
	| { kind: "rate-limit-give-up"; service: string; status: number };

/**
 * What the run does when its pause starts, when it ends, and when it has lasted the policy's `maxPauseMs` and will not end. `pause` resolves
 * once no input can apply, with false when it could not hold input back.
 */
export type PauseEffects = { pause: () => Promise<boolean>; resume: () => Promise<void>; giveUp: () => void };

/** One model call: each attempt has `attemptMs` for headers, then `attemptMs` to finish its body. Its HTTP status goes to `statuses` when given. Waits between attempts do not count. */
export type CallLimits = { attemptMs: number; statuses?: number[] };

/** The largest timer delay. A model client's own deadline counts the rate-limit waits; set to this it never ends a call, and `CallLimits.attemptMs` limits each attempt instead. */
export const NO_CALL_DEADLINE_MS = 2 ** 31 - 1;

const calls = new AsyncLocalStorage<CallLimits>();

const attempt: typeof globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const call = calls.getStore();

		if (call === undefined) return fetch(input, init);
		const late = new AbortController();
		const timer = setTimeout(() => late.abort(new DOMException(`no answer in ${call.attemptMs} ms`, "TimeoutError")), call.attemptMs);

		try {
			const response = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, late.signal]) : late.signal });

			call.statuses?.push(response.status);
			clearTimeout(timer);

			if (response.body === null) return response;
			const reader = response.body.getReader();
			const bodyTimer = setTimeout(() => late.abort(new DOMException(`answer body unfinished after ${call.attemptMs} ms`, "TimeoutError")), call.attemptMs);

			const body = new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const next = await reader.read();

						if (next.done) {
							clearTimeout(bodyTimer);
							controller.close();
						} else controller.enqueue(next.value);
					} catch (error) {
						clearTimeout(bodyTimer);
						controller.error(error);
					}
				},
				cancel(reason) {
					clearTimeout(bodyTimer);

					return reader.cancel(reason);
				},
			});

			return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
		} finally {
			clearTimeout(timer);
		}
	},
	{ preconnect: globalThis.fetch.preconnect },
);

/**
 * The run's one rate-limit pause, shared by every model call of the run: the main loop's and the broker's. A 429 or 529 is waited out and
 * the request sent again (agent-ts's `rateLimitedFetch`), and the run is paused from the first refusal until the last wait ends. Each wait,
 * the resume and a give-up are lines of `file`, in the order they happen: a wait's once `effects.pause` has held input back, the resume's
 * before `effects.resume`. A pause that could not hold input back is given up on at its first wait.
 * `fetchAs(service, call)` is the fetch of the model calls of `service`, each attempt limited as `call` says.
 */
export const runRateLimits = (file: string, effects: PauseEffects, policy: RateLimitPolicy = RATE_LIMIT_POLICY) => {
	const write = (line: PauseLine): void => appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...line })}\n`, { mode: 0o600 });
	let steps = Promise.resolve();
	let held = true;
	let gaveUp = false;

	const inTurn = (step: () => void | Promise<void>): void => {
		steps = steps.then(step);
	};

	const giveUp = ({ service, status }: Refusal): void => {
		if (gaveUp) return;
		gaveUp = true;
		write({ kind: "rate-limit-give-up", service, status });
		effects.giveUp();
	};

	const send = rateLimitedFetch(
		attempt,
		{
			onPause: () =>
				inTurn(async () => {
					held = await effects.pause();
				}),
			onWait: (refusal) => inTurn(() => (held ? write({ kind: "rate-limit-wait", service: refusal.service, status: refusal.status, wait_ms: Math.round(refusal.waitMs), retry_after_ms: refusal.retryAfterMs }) : giveUp(refusal))),
			onResume: (pausedMs) =>
				inTurn(async () => {
					if (gaveUp) return;
					write({ kind: "rate-limit-resume", paused_ms: Math.round(pausedMs) });
					await effects.resume();
				}),
			onGiveUp: (refusal) => inTurn(() => giveUp(refusal)),
		},
		{ policy },
	);

	const fetchAs = (service: string, call: CallLimits): typeof globalThis.fetch =>
		Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => inModelCall(noTrace, service, null, () => calls.run(call, () => send(input, init))), { preconnect: globalThis.fetch.preconnect });

	return { fetchAs };
};

export type RateLimits = ReturnType<typeof runRateLimits>;
