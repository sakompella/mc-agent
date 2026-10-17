import { Result } from "better-result";
import type { Clock } from "../clock.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type GuiAnswer, type GuiPacket, type GuiPolicy, type PolicyResult } from "./policy.ts";

/** A controller that answers from a function. The tests use it for the movement and GUI controllers: the path, not the play. */
export type MovementScript = (packet: ControlPacket, call: number) => PolicyResult | DecisionError;

export type GuiScript = (packet: GuiPacket, call: number) => GuiAnswer | DecisionError;

export type ScriptedOptions = {
	clock: Clock;
	/** How long call `n` takes, in clock time. Late replies come from a long latency. */
	latencyMs?: (call: number) => number;
};

const settle = <T>(answer: T | DecisionError, isError: (value: T | DecisionError) => value is DecisionError): Result<T, DecisionError> => (isError(answer) ? Result.err(answer) : Result.ok(answer));

const isFailure = <T>(answer: T | DecisionError): answer is DecisionError => answer instanceof DecisionError;

export class ScriptedMovement implements ControlPolicy {
	calls = 0;
	/** Every packet it was asked about, for the tests. */
	readonly packets: ControlPacket[] = [];
	constructor(
		private readonly script: MovementScript,
		private readonly options: ScriptedOptions,
	) {}

	async propose(packet: ControlPacket, signal: AbortSignal): Promise<Result<PolicyResult, DecisionError>> {
		const call = this.calls++;
		this.packets.push(packet);
		await this.options.clock.sleep(this.options.latencyMs?.(call) ?? 0);
		signal.throwIfAborted();

		return settle(this.script(packet, call), isFailure);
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
		await this.options.clock.sleep(this.options.latencyMs?.(call) ?? 0);
		signal.throwIfAborted();

		return settle(this.script(packet, call), isFailure);
	}
}
