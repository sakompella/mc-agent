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

/** The HTTP statuses of the model call this code runs in, one per attempt. */
const attempts = new AsyncLocalStorage<number[]>();

const recordedFetch: typeof globalThis.fetch = Object.assign(
	async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		const response = await fetch(input, init);

		attempts.getStore()?.push(response.status);

		return response;
	},
	{ preconnect: globalThis.fetch.preconnect },
);

/**
 * The run's one rate-limit pause, shared by every model call of the run: the main loop's and the broker's. A 429 or 529 is waited out and
 * the request sent again (agent-ts's `rateLimitedFetch`), and the run is paused from the first refusal until the last wait ends. Each wait,
 * the resume and a give-up are lines of `file`, in the order they happen: a wait's once `effects.pause` has held input back, the resume's
 * before `effects.resume`. A pause that could not hold input back is given up on at its first wait.
 * `fetchAs(service, statuses?)` is the fetch of the model calls of `service`; given `statuses`, it pushes each attempt's status there.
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
		recordedFetch,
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

	const fetchAs = (service: string, statuses?: number[]): typeof globalThis.fetch =>
		Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => inModelCall(noTrace, service, null, () => (statuses === undefined ? send(input, init) : attempts.run(statuses, () => send(input, init)))), { preconnect: globalThis.fetch.preconnect });

	return { fetchAs };
};

export type RateLimits = ReturnType<typeof runRateLimits>;
