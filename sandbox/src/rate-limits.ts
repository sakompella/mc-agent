import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { TaggedError } from "better-result";
import { type Static, Type } from "typebox";
import { RATE_LIMIT_POLICY, type RateLimitPolicy, type Refusal, rateLimitedFetch } from "./models/rate-limit.ts";
import { inModelCall } from "./models/service.ts";
import { recordParser } from "./record-parser.ts";

const Answer = { service: Type.String(), status: Type.Number(), headers: Type.Record(Type.String(), Type.String()), body: Type.String() };

/** The wait lines of runs from before the answer was logged have neither headers nor body. */
const { headers, body, ...Status } = Answer;

const PauseEvent = Type.Union([
	Type.Object({
		kind: Type.Literal("rate-limit-wait"),
		...Status,
		headers: Type.Optional(headers),
		body: Type.Optional(body),
		wait_ms: Type.Number(),
		retry_after_ms: Type.Union([Type.Number(), Type.Null()]),
	}),
	Type.Object({ kind: Type.Literal("model-error"), ...Answer }),
	Type.Object({ kind: Type.Literal("rate-limit-resume"), paused_ms: Type.Number() }),
	Type.Object({ kind: Type.Literal("rate-limit-give-up"), service: Type.String(), status: Type.Number() }),
	Type.Object({ kind: Type.Literal("control-lost"), reason: Type.String(), session: Type.String(), expires_at: Type.Union([Type.String(), Type.Null()]) }),
	Type.Object({ kind: Type.Literal("control-regained"), paused_ms: Type.Number() }),
	Type.Object({ kind: Type.Literal("control-give-up"), paused_ms: Type.Number() }),
]);

/**
 * A line of the run's `rate-limits.jsonl`, stamped `t` when it was written: the lines the evaluator follows (`liveeval/src/pause.ts`). Besides the rate-limit
 * waits it holds the control outages: a `control-lost` once input is held back after the bridge control session was lost, then a `control-regained` once it is
 * taken back, or a `control-give-up` when the outages lasted too long and the run fails.
 */
export const PauseLine = Type.Intersect([Type.Object({ t: Type.String() }), PauseEvent]);

export type PauseLine = Static<typeof PauseLine>;

export class PauseLineInvalid extends TaggedError("PauseLineInvalid")<{ message: string }> {}

export const parsePauseLine = recordParser(PauseLine, PauseLineInvalid);

/** Appends `line`, stamped now, to the run's pause events file `file`. */
export const appendPauseLine = (file: string, line: Static<typeof PauseEvent>): void =>
	appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), ...line } satisfies PauseLine)}\n`, { mode: 0o600 });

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
 * the request sent again (`rateLimitedFetch`, `models/rate-limit.ts`), and the run is paused from the first refusal until the last wait ends. Each wait,
 * the resume and a give-up are lines of `file`, in the order they happen: a wait's once `effects.pause` has held input back, the resume's
 * before `effects.resume`. A pause that could not hold input back is given up on at its first wait.
 * `fetchAs(service, call)` is the fetch of the model calls of `service`, each attempt limited as `call` says.
 */
export const runRateLimits = (file: string, effects: PauseEffects, policy: RateLimitPolicy = RATE_LIMIT_POLICY) => {
	const write = (line: Static<typeof PauseEvent>): void => appendPauseLine(file, line);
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
			onWait: (refusal) =>
				inTurn(() =>
					held
						? write({
								kind: "rate-limit-wait",
								service: refusal.service,
								status: refusal.status,
								headers: refusal.headers,
								body: refusal.body,
								wait_ms: Math.round(refusal.waitMs),
								retry_after_ms: refusal.retryAfterMs,
							})
						: giveUp(refusal),
				),
			onResume: (pausedMs) =>
				inTurn(async () => {
					if (gaveUp) return;
					write({ kind: "rate-limit-resume", paused_ms: Math.round(pausedMs) });
					await effects.resume();
				}),
			onError: (answer) => write({ kind: "model-error", ...answer }),
			onGiveUp: (refusal) => inTurn(() => giveUp(refusal)),
		},
		{ policy },
	);

	const fetchAs = (service: string, call: CallLimits): typeof globalThis.fetch =>
		Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => inModelCall(service, () => calls.run(call, () => send(input, init))), {
			preconnect: globalThis.fetch.preconnect,
		});

	return { fetchAs };
};

export type RateLimits = ReturnType<typeof runRateLimits>;
