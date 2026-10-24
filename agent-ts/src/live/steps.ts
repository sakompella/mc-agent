import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AcceptedAction, ActionProposal, ActionState, ControllerPath, DecisionPath, MotorIntent, ObservationMeta, Rejection, RefusedDecision, SessionEvent } from "../../../sandbox/src/bridge/domain.ts";
import type { ActionId, DecisionId, Instant, ObservationId } from "../../../sandbox/src/bridge/ids.ts";

/** Token counts in the names `liveeval/run.py` `log_stats` reads. */
export type StepUsage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };

/** What the call that chose an input cost and took, as the policy wrapper or the main model's reply reported it. */
export type CallCost = { latencyMs: number; usage: StepUsage | null };

/**
 * One line of the step log: one decision's outcome, an input the bridge applied (`refused` null) or one that was refused and so never
 * applied (`refused` is why). The keys are the ones `liveeval/run.py` (`log_stats`) and `server_telemetry.step_before` read, plus where
 * the input came from. `latency_ms` is the decision that chose it: the movement or GUI controller's call, or the main model's last reply
 * for its own tool calls. `dropped_stale` is a refusal that says the world changed since the picture. `action` is null for a reply the
 * session did not admit, since no action was made.
 */
export type StepLine = {
	t: string;
	step: number;
	path: DecisionPath;
	control: string;
	amount: number | null;
	reason: string;
	action: ActionId | null;
	decision: string | null;
	frame_age_ms: number;
	latency_ms: number;
	usage: StepUsage | null;
	timeout: boolean;
	dropped_stale: boolean;
	error: string | null;
	refused: Rejection | null;
};

/** Local time without a zone, as Python's `datetime.isoformat` writes it, which is what `step_before` parses. */
export const localIso = (wallMs: number): string => new Date(wallMs - new Date(wallMs).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

/** The control names of `CONTEXT.md` where one fits, so the step log reads like the earlier agents' logs. */
export type StepControl = { control: string; amount: number | null };

export function controlOf(intent: MotorIntent): StepControl {
	switch (intent.kind) {
		case "move":
		case "drive":
			return { control: { forward: "forward", back: "back_off", left: "strafe_left", right: "strafe_right" }[intent.direction] + (intent.jump ? "+jump" : ""), amount: intent.kind === "move" ? intent.duration : null };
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
		case "keys":
			return { control: intent.keys.join("+"), amount: null };
	}
}

/** The refusals that say the world changed since the picture the reply was chosen on. The others are in `refused`, not here. */
const WORLD_CHANGED: readonly Rejection[] = ["stale-basis", "intervening-input"];

/** What one line says: a decision and what became of it. */
type Outcome = Pick<RefusedDecision, "path" | "decision" | "basedOn" | "at"> & { proposal: ActionProposal; action: ActionId | null; refused: Rejection | null };

const proposed = (action: AcceptedAction): Pick<Outcome, "path" | "proposal" | "decision" | "basedOn"> => ({ path: action.path, proposal: action.proposal, decision: action.decision, basedOn: action.basedOn });

type Decision = { startedAt: Instant; returnedAt: Instant | null; observation: ObservationMeta };

/**
 * Builds the step log from the session's events as they become durable. It remembers the decisions and observations a decision's
 * outcome points back to, and writes one line when the bridge reports an action applied, one when the session refuses a reply or a
 * direct action, and one when the input controller rejects an accepted action that never ran. `costOf` gives the controllers' call
 * costs by frame.
 */
export class StepLog {
	private steps = 0;
	private readonly decisions = new Map<DecisionId, Decision>();
	private readonly observations = new Map<ObservationId, ObservationMeta>();
	private readonly ran = new Set<ActionId>();
	private lastReply: CallCost = { latencyMs: 0, usage: null };

	constructor(
		readonly file: string,
		private readonly wallOf: (at: Instant) => number,
		private readonly costOf: (path: ControllerPath, frameSha: string) => CallCost | null,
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

	/** A reply or direct action the session did not admit. Call it after the event that caused it, as `runtime.ts` does. A reply that proposed no action has no step to log. */
	onRefusal(refusal: RefusedDecision): void {
		const { proposal } = refusal;

		if (proposal !== null) this.write({ ...refusal, proposal, action: null, refused: refusal.reason });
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
				this.onAction(event.state, event.at);
				break;
			default:
				break;
		}
	}

	private onAction(state: ActionState, at: Instant): void {
		if (state.kind === "running") {
			this.ran.add(state.action.id);
			this.write({ ...proposed(state.action), at: state.appliedLocal, action: state.action.id, refused: null });
		} else if (state.kind === "terminal" && state.outcome.kind === "rejected" && !this.ran.has(state.id)) {
			this.write({ ...proposed(state.action), at, action: state.id, refused: state.outcome.reason });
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

		for (const oldest of this.ran) {
			if (this.ran.size <= 256) break;
			this.ran.delete(oldest);
		}
	}

	private write(outcome: Outcome): void {
		const decision = outcome.decision === null ? null : (this.decisions.get(outcome.decision) ?? null);
		const observation = decision?.observation ?? (outcome.basedOn === null ? null : this.observations.get(outcome.basedOn)) ?? null;
		const cost = outcome.path === "direct" || observation === null ? this.lastReply : this.costOf(outcome.path, observation.image.sha256);
		const latency = decision !== null && decision.returnedAt !== null ? decision.returnedAt - decision.startedAt : (cost?.latencyMs ?? 0);
		const { control, amount } = controlOf(outcome.proposal.intent);
		this.steps += 1;

		const line: StepLine = {
			t: localIso(this.wallOf(outcome.at)),
			step: this.steps,
			path: outcome.path,
			control,
			amount,
			reason: outcome.proposal.reason,
			action: outcome.action,
			decision: outcome.decision,
			frame_age_ms: observation === null ? 0 : Math.round(outcome.at - observation.receivedAt + observation.captureAgeUpperMs),
			latency_ms: Math.round(latency),
			usage: cost?.usage ?? null,
			timeout: false,
			dropped_stale: outcome.refused !== null && WORLD_CHANGED.includes(outcome.refused),
			error: null,
			refused: outcome.refused,
		};

		appendFileSync(this.file, `${JSON.stringify(line)}\n`);
	}
}
