import { Console, Deferred, Effect } from "effect";
import { Stop, stoppedWithin } from "./runner.ts";

/** First wait and cap after a run the agent's model service rate-limited; each wait doubles. */
const RATE_LIMIT_WAIT_S = [120, 900] as const;

/**
 * Plays the attempt `once` makes, again while it is rate-limited and retries are left; the rate-limited ones stay in their run directories. Answers the last attempt's result. The
 * first stop signal, during an attempt or the wait after it, is the end of the retries.
 */
export const retried = <E, R>(once: Effect.Effect<{ readonly status: string; readonly run_dir: string }, E, R>, retries: number) =>
	Effect.gen(function* () {
		const { requested } = yield* Stop;
		let result = yield* once;
		let wait: number = RATE_LIMIT_WAIT_S[0];

		for (let retry = 0; retry < retries && result.status === "rate-limited" && !(yield* Deferred.isDone(requested)); retry++) {
			yield* Console.error(`rate-limited (${result.run_dir}): running it again in ${wait / 60} min`);

			if (yield* stoppedWithin(`${wait} seconds`)) break;
			result = yield* once;
			wait = Math.min(wait * 2, RATE_LIMIT_WAIT_S[1]);
		}

		return result;
	});
