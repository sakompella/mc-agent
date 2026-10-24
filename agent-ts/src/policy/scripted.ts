import { Result } from "better-result";
import type { Clock } from "../../../sandbox/src/bridge/clock.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type GuiAnswer, type GuiPacket, type GuiPolicy, type PolicyResult, type ReviewPolicy, type ReviewResult } from "./policy.ts";

/** A controller that answers from a function. The tests use it for the movement and GUI controllers: the path, not the play. */
export type MovementScript<R extends PolicyResult = PolicyResult> = (packet: ControlPacket, call: number) => R | DecisionError;

export type GuiScript = (packet: GuiPacket, call: number) => GuiAnswer | DecisionError;

export type ReviewScript = (packet: ControlPacket, call: number) => ReviewResult | DecisionError;

export type ScriptedOptions = {
	clock: Clock;
	/** How long call `n` takes, in clock time. Late replies come from a long latency. */
	latencyMs?: (call: number) => number;
	/** An aborted call answers `aborted` when its latency is over, as the real policies do. With this set it answers as if it were not aborted, like a service that cannot cancel. */
	ignoreAbort?: boolean;
};

const isFailure = <T>(answer: T | DecisionError): answer is DecisionError => answer instanceof DecisionError;

async function answerLater<T>(options: ScriptedOptions, call: number, signal: AbortSignal, script: () => T | DecisionError): Promise<Result<T, DecisionError>> {
	await options.clock.sleep(options.latencyMs?.(call) ?? 0);

	if (signal.aborted && options.ignoreAbort !== true) return Result.err(new DecisionError({ why: "aborted", message: "the call was aborted" }));
	const answer = script();

	return isFailure(answer) ? Result.err(answer) : Result.ok(answer);
}

export class ScriptedMovement<R extends PolicyResult = PolicyResult> implements ControlPolicy<R> {
	calls = 0;
	/** Every packet it was asked about, for the tests. */
	readonly packets: ControlPacket[] = [];
	constructor(
		private readonly script: MovementScript<R>,
		private readonly options: ScriptedOptions,
	) {}

	async propose(packet: ControlPacket, signal: AbortSignal): Promise<Result<R, DecisionError>> {
		const call = this.calls++;
		this.packets.push(packet);

		return answerLater(this.options, call, signal, () => this.script(packet, call));
	}
}

/** Movement's review in cruise, answering from a function. */
export class ScriptedReview implements ReviewPolicy {
	calls = 0;
	/** Every packet it was asked about, for the tests. */
	readonly packets: ControlPacket[] = [];
	constructor(
		private readonly script: ReviewScript,
		private readonly options: ScriptedOptions,
	) {}

	async review(packet: ControlPacket, signal: AbortSignal): Promise<Result<ReviewResult, DecisionError>> {
		const call = this.calls++;
		this.packets.push(packet);

		return answerLater(this.options, call, signal, () => this.script(packet, call));
	}
}

export class ScriptedGui implements GuiPolicy {
	calls = 0;
	/** Every packet it was asked about, for the tests. */
	readonly packets: GuiPacket[] = [];
	constructor(
		private readonly script: GuiScript,
		private readonly options: ScriptedOptions,
	) {}

	async propose(packet: GuiPacket, signal: AbortSignal): Promise<Result<GuiAnswer, DecisionError>> {
		const call = this.calls++;
		this.packets.push(packet);

		return answerLater(this.options, call, signal, () => this.script(packet, call));
	}
}
