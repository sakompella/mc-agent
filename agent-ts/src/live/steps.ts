import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AcceptedAction, DecisionPath, MotorIntent, ObservationMeta, SessionEvent } from "../domain.ts";
import type { DecisionId, Instant, ObservationId } from "../ids.ts";

/** Token counts in the names `liveeval/run.py` `log_stats` reads. */
export type StepUsage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };

/** What the call that chose an input cost and took, as the policy wrapper or the main model's reply reported it. */
export type CallCost = { latencyMs: number; usage: StepUsage | null };

/**
 * One line of the step log: one input the bridge applied. The keys are the ones `liveeval/run.py` (`log_stats`) and
 * `server_telemetry.step_before` read, plus where the input came from. `latency_ms` is the decision that chose it: the movement or GUI
 * controller's call, or the main model's last reply for its own tool calls.
 */
export type StepLine = {
	t: string;
	step: number;
	path: DecisionPath;
	control: string;
	amount: number | null;
	reason: string;
	action: string;
	decision: string | null;
	frame_age_ms: number;
	latency_ms: number;
	usage: StepUsage | null;
	timeout: boolean;
	dropped_stale: boolean;
	error: string | null;
};

/** Local time without a zone, as Python's `datetime.isoformat` writes it, which is what `step_before` parses. */
export const localIso = (wallMs: number): string => new Date(wallMs - new Date(wallMs).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

/** The control names of `CONTEXT.md` where one fits, so the step log reads like the earlier agents' logs. */
export type StepControl = { control: string; amount: number | null };

export function controlOf(intent: MotorIntent): StepControl {
	switch (intent.kind) {
		case "move":
			return { control: { forward: "forward", back: "back_off", left: "strafe_left", right: "strafe_right" }[intent.direction] + (intent.jump ? "+jump" : ""), amount: intent.duration };
		case "look":
			return { control: intent.yaw < 0 ? "turn_left" : intent.yaw > 0 ? "turn_right" : "look", amount: intent.yaw === 0 ? intent.pitch : intent.yaw };
		case "tap":
			return { control: intent.key, amount: null };
		case "hold-interaction":
			return { control: intent.button, amount: intent.duration };
		case "ui-click":
			return { control: "click", amount: null };
		case "stop":
			return { control: "stop", amount: null };
	}
}

type Decision = { startedAt: Instant; returnedAt: Instant | null; observation: ObservationMeta };

/**
 * Builds the step log from the session's events as they become durable. It remembers the decisions and observations an applied action
 * points back to, and writes one line when the bridge reports the action applied. `costOf` gives the controllers' call costs by frame.
 */
export class StepLog {
	private steps = 0;
	private readonly decisions = new Map<DecisionId, Decision>();
	private readonly observations = new Map<ObservationId, ObservationMeta>();
	private lastReply: CallCost = { latencyMs: 0, usage: null };

	constructor(
		readonly file: string,
		private readonly wallOf: (at: Instant) => number,
		private readonly costOf: (path: "movement" | "gui", frameSha: string) => CallCost | null,
	) {
		mkdirSync(dirname(file), { recursive: true });
	}

	get count(): number {
		return this.steps;
	}

	/** The main model's last reply: the decision behind its own tool calls. */
	reply(cost: CallCost): void {
		this.lastReply = cost;
	}

	onEvent(event: SessionEvent): void {
		switch (event.kind) {
			case "decision-started":
				this.decisions.set(event.decision, { startedAt: event.at, returnedAt: null, observation: event.observation });
				this.observations.set(event.observation.id, event.observation);
				this.trim();
				break;
			case "decision-returned": {
				const decision = this.decisions.get(event.decision);

				if (decision !== undefined) decision.returnedAt = event.at;
				break;
			}

			case "direct":
				this.observations.set(event.observation.id, event.observation);
				break;
			case "action":
				if (event.state.kind === "running") this.write(event.state.action, event.state.appliedLocal);
				break;
			default:
				break;
		}
	}

	private trim(): void {
		for (const oldest of this.decisions.keys()) {
			if (this.decisions.size <= 256) break;
			this.decisions.delete(oldest);
		}

		for (const oldest of this.observations.keys()) {
			if (this.observations.size <= 256) break;
			this.observations.delete(oldest);
		}
	}

	private write(action: AcceptedAction, appliedAt: Instant): void {
		const decision = action.decision === null ? null : (this.decisions.get(action.decision) ?? null);
		const observation = decision?.observation ?? this.observations.get(action.basedOn) ?? null;
		const cost = action.path === "direct" || observation === null ? this.lastReply : this.costOf(action.path, observation.image.sha256);
		const latency = decision !== null && decision.returnedAt !== null ? decision.returnedAt - decision.startedAt : (cost?.latencyMs ?? 0);
		const { control, amount } = controlOf(action.proposal.intent);
		this.steps += 1;

		const line: StepLine = {
			t: localIso(this.wallOf(appliedAt)),
			step: this.steps,
			path: action.path,
			control,
			amount,
			reason: action.proposal.reason,
			action: action.id,
			decision: action.decision,
			frame_age_ms: observation === null ? 0 : Math.round(appliedAt - observation.receivedAt + observation.captureAgeUpperMs),
			latency_ms: Math.round(latency),
			usage: cost?.usage ?? null,
			timeout: false,
			dropped_stale: false,
			error: null,
		};

		appendFileSync(this.file, `${JSON.stringify(line)}\n`);
	}
}
