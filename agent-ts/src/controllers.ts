import { Result } from "better-result";
import type { Clock } from "./clock.ts";
import type { SessionController } from "./controller.ts";
import type { AgentSession, DecisionBasis, DecisionFailure, DecisionPath } from "./domain.ts";
import type { DecisionId, Instant, ObservationId } from "./ids.ts";
import { decisionId, instant, text } from "./ids.ts";
import type { ErrorSink } from "./errors.ts";
import { renderCrosshair } from "./crosshair.ts";
import { renderEntities } from "./entities.ts";
import { renderHeightGrid } from "./height-grid.ts";
import type { FrameHub, HubFrame } from "./observation.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type GuiPacket, type GuiPolicy } from "./policy/policy.ts";
import { renderScreenState } from "./screen.ts";
import type { FrameStore } from "./frames.ts";
import type { Transition } from "./domain.ts";

export type ControllersConfig = {
	tickMs: number;
	/** At most two movement requests a second, one in flight. */
	movementMinIntervalMs: number;
	guiMinIntervalMs: number;
	callLimitMs: number;
	movementMaxFrameAgeMs: number;
	guiMaxFrameAgeMs: number;
	backoffBaseMs: number;
	backoffMaxMs: number;
};

export const DEFAULT_CONTROLLERS: ControllersConfig = {
	tickMs: 100,
	movementMinIntervalMs: 500,
	guiMinIntervalMs: 400,
	callLimitMs: 8000,
	movementMaxFrameAgeMs: 400,
	guiMaxFrameAgeMs: 2000,
	backoffBaseMs: 1000,
	backoffMaxMs: 30_000,
};

export type ControllersDeps = {
	controller: SessionController;
	hub: FrameHub;
	store: FrameStore;
	clock: Clock;
	movement: ControlPolicy;
	gui: GuiPolicy;
	config?: ControllersConfig;
	apply: (transition: Transition | null) => Promise<void>;
	onError?: ErrorSink;
};

type Call = { decision: DecisionId; abort: AbortController };

/**
 * Runs the two controllers under the main model, and the timers that end an instruction. The movement controller works while the main
 * model's instruction stands and the screen is the game; the GUI controller works while it owns the input. They never both run. Each has
 * at most one call in flight, a newer frame replaces an older one, and a failed call backs off. All of it is recorded in the session.
 */
export class Controllers {
	private readonly config: ControllersConfig;
	private movementCall: Call | null = null;
	private guiCall: Call | null = null;
	private lastMovement = Number.NEGATIVE_INFINITY;
	private lastGui = Number.NEGATIVE_INFINITY;
	private lastFailureAt = Number.NEGATIVE_INFINITY;
	private lastMovementFrame: ObservationId | null = null;
	private progressReportedFor = -1;
	private readonly flights = new Set<Promise<void>>();

	constructor(private readonly deps: ControllersDeps) {
		this.config = deps.config ?? DEFAULT_CONTROLLERS;
	}

	abortAll(): void {
		this.movementCall?.abort.abort();
		this.guiCall?.abort.abort();
	}

	async drain(): Promise<void> {
		while (this.flights.size > 0) await Promise.all(this.flights);
	}

	private track(work: Promise<void>): void {
		const flight = work.catch((error) => this.deps.onError?.(String(error))).finally(() => this.flights.delete(flight));
		this.flights.add(flight);
	}

	async tick(): Promise<void> {
		const { controller, clock } = this.deps;
		const { mode } = controller.state;

		if (mode === "stopped" || mode === "paused") return;
		await this.timers(instant(clock.now()));
		await this.launchMovement(instant(clock.now()));
		await this.launchGui(instant(clock.now()));
	}

	private async dispatch(body: Parameters<SessionController["dispatch"]>[0]): Promise<void> {
		await this.deps.apply(await this.deps.controller.dispatch(body));
	}

	private async timers(now: Instant): Promise<void> {
		const { instruction, owner } = this.deps.controller.state.control;

		if (instruction === null) return;

		if (instruction.validUntil <= now) {
			await this.dispatch({ kind: "timer", timer: "instruction-expired", instructionRevision: instruction.revision });

			return;
		}

		const idleFor = now - Math.max(this.deps.hub.lastChangeAt, instruction.startedAt);

		if (owner === "movement" && idleFor >= instruction.progressWindowMs && this.progressReportedFor !== instruction.revision) {
			this.progressReportedFor = instruction.revision;
			await this.dispatch({ kind: "timer", timer: "no-progress", instructionRevision: instruction.revision });
		}
	}

	private backedOff(now: Instant): boolean {
		const calls = this.deps.controller.state.failures.calls;

		return calls > 0 && now - this.lastFailureAt < Math.min(this.config.backoffMaxMs, this.config.backoffBaseMs * 2 ** (calls - 1));
	}

	private basisOf(path: DecisionPath, observation: ObservationId): DecisionBasis {
		const { control, safetyRevision } = this.deps.controller.state;

		return { observation, safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path };
	}

	private async launchMovement(now: Instant): Promise<void> {
		const { controller, hub, store } = this.deps;
		const s = controller.state;
		const { control } = s;

		if (this.movementCall !== null || control.owner !== "movement" || control.instruction === null || s.mode === "disconnected" || s.screen.kind !== "game") return;

		if (s.inflight.movement !== null || s.inflight.gui !== null) return;
		const held = control.action;

		if (held !== null && held.kind !== "terminal" && held.action.path !== "movement") return;

		if (now - this.lastMovement < this.config.movementMinIntervalMs || this.backedOff(now)) return;
		const frame = hub.latest(this.config.movementMaxFrameAgeMs);

		if (frame === null || frame.observation.id === this.lastMovementFrame) return;
		hub.track(control.instruction.anchor);
		const decision = decisionId(s.counters.decision + 1);
		let packet: ControlPacket | null = null;

		const started = await controller.dispatchFrom((state, at) => {
			const { instruction } = state.control;

			if (instruction === null || state.inflight.movement !== null || state.counters.decision + 1 !== Number(decision.slice(1))) return null;
			packet = this.controlPacket(state, frame, at);

			return { kind: "decision-started", decision, basis: this.basisOf("movement", frame.observation.id), observation: frame.observation };
		});

		if (started === null || packet === null) return;
		store.pin(frame.observation.image);
		this.lastMovement = now;
		this.lastMovementFrame = frame.observation.id;
		const abort = new AbortController();
		this.movementCall = { decision, abort };
		this.track(this.runMovement(decision, packet, frame.observation.id, abort));
	}

	private controlPacket(state: AgentSession, { observation, heightGrid, crosshair, entities }: HubFrame, at: Instant): ControlPacket {
		const action = state.control.action;
		const running = action !== null && action.kind !== "terminal" ? action.action : null;

		return {
			image: observation.image,
			ageMs: Math.max(0, Math.round(at - observation.receivedAt + observation.captureAgeUpperMs)),
			instruction: state.control.instruction?.text ?? "",
			input: { running: running === null ? null : running.proposal.intent.kind, remainingMs: running === null ? null : Math.max(0, Math.round(running.validUntil - at)) },
			outcomes: state.recent.slice(-2),
			screen: state.screen.kind,
			heightGrid: heightGrid === null ? null : renderHeightGrid(heightGrid),
			crosshair: crosshair === null ? null : renderCrosshair(crosshair),
			entities: entities === null ? null : renderEntities(entities),
		};
	}

	private async race<T>(call: Promise<Result<T, DecisionError>>, abort: AbortController): Promise<Result<T, DecisionError>> {
		const timeout = this.deps.clock.sleep(this.config.callLimitMs).then(() => {
			abort.abort();

			return Result.err(new DecisionError({ why: "timeout", message: "the call took too long" }));
		});

		return Promise.race([call, timeout]);
	}

	private async runMovement(decision: DecisionId, packet: ControlPacket, observation: ObservationId, abort: AbortController): Promise<void> {
		const outcome = await this.race(this.deps.movement.propose(packet, abort.signal), abort);

		if (this.movementCall?.decision === decision) this.movementCall = null;
		const basis = this.basisOf("movement", observation);
		await outcome.match({
			ok: (result) => (result.kind === "act" ? this.dispatch({ kind: "decision-returned", decision, basis: this.startedBasis(decision, basis), proposal: result.proposal }) : this.dispatch({ kind: "hand-back", decision, reason: result.reason, why: result.why })),
			err: (error) => this.failed(decision, "movement", error),
		});
	}

	/** The basis the decision was started under, so a reply that comes back after an interruption is refused as stale. */
	private startedBasis(decision: DecisionId, fallback: DecisionBasis): DecisionBasis {
		const { inflight } = this.deps.controller.state;
		const slot = inflight.movement?.decision === decision ? inflight.movement : inflight.gui?.decision === decision ? inflight.gui : null;

		return slot === null ? fallback : slot.basis;
	}

	private async failed(decision: DecisionId, path: "movement" | "gui", error: DecisionError): Promise<void> {
		this.lastFailureAt = this.deps.clock.now();
		const why: DecisionFailure = error.why;
		await this.dispatch({ kind: "decision-failed", decision, path, why, detail: why === "aborted" ? null : text(error.message, 200) });
	}

	private async launchGui(now: Instant): Promise<void> {
		const { controller, hub, store } = this.deps;
		const s = controller.state;
		const { control } = s;

		if (this.guiCall !== null || control.owner !== "gui" || s.inflight.gui !== null || s.inflight.movement !== null) return;

		if (s.mode === "paused" || s.mode === "stopped") return;
		const held = control.action;

		if (held !== null && held.kind !== "terminal") return;

		if (now - this.lastGui < this.config.guiMinIntervalMs || this.backedOff(now)) return;
		const frame = hub.latest(this.config.guiMaxFrameAgeMs);

		if (frame === null) return;
		const decision = decisionId(s.counters.decision + 1);
		let packet: GuiPacket | null = null;

		const started = await controller.dispatchFrom((state, at) => {
			if (state.control.owner !== "gui" || state.inflight.gui !== null || state.counters.decision + 1 !== Number(decision.slice(1))) return null;
			packet = {
				observation: frame.observation.id,
				image: frame.observation.image,
				ageMs: Math.max(0, Math.round(at - frame.observation.receivedAt + frame.observation.captureAgeUpperMs)),
				screenText: renderScreenState(state.screen),
				instruction: state.control.gui.instruction ?? state.control.instruction?.text ?? null,
				recent: state.control.gui.recent,
			};

			return { kind: "decision-started", decision, basis: this.basisOf("gui", frame.observation.id), observation: frame.observation };
		});

		if (started === null || packet === null) return;
		store.pin(frame.observation.image);
		this.lastGui = now;
		const abort = new AbortController();
		this.guiCall = { decision, abort };
		this.track(this.runGui(decision, packet, frame.observation.id, abort));
	}

	private async runGui(decision: DecisionId, packet: GuiPacket, observation: ObservationId, abort: AbortController): Promise<void> {
		const outcome = await this.race(this.deps.gui.propose(packet, abort.signal), abort);

		if (this.guiCall?.decision === decision) this.guiCall = null;
		const basis = this.basisOf("gui", observation);
		await outcome.match({
			ok: (answer) =>
				answer.kind === "act"
					? this.dispatch({ kind: "decision-returned", decision, basis: this.startedBasis(decision, basis), proposal: answer.proposal })
					: this.dispatch({ kind: "gui-finished", outcome: answer.outcome, ok: answer.ok }),
			err: (error) => this.failed(decision, "gui", error),
		});
	}
}
