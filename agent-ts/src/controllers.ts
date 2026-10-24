import { Result } from "better-result";
import type { Clock } from "../../sandbox/src/bridge/clock.ts";
import { pictureShowsInputs } from "./admit.ts";
import type { SessionController } from "./controller.ts";
import { type ActionMode, type AgentSession, type ControllerPath, type DecisionBasis, type DecisionFailure, type DecisionPath, liveActions, type MotorIntent, type WorldPath, worldPathOf } from "../../sandbox/src/bridge/domain.ts";
import type { DecisionId, Instant, ObservationId } from "../../sandbox/src/bridge/ids.ts";
import { decisionId, instant, text } from "../../sandbox/src/bridge/ids.ts";
import type { ErrorSink } from "../../sandbox/src/bridge/errors.ts";
import { renderCrosshair } from "../../sandbox/src/bridge/crosshair.ts";
import { renderEntities } from "../../sandbox/src/bridge/entities.ts";
import { renderHeightGrid } from "../../sandbox/src/bridge/height-grid.ts";
import type { FrameHub, HubFrame } from "./observation.ts";
import { type ControlPacket, type ControlPolicy, DecisionError, type GuiPacket, type GuiPolicy, type InstinctPolicy, type InstinctResult, type PolicyResult, type ReviewPolicy } from "./policy/policy.ts";
import { renderScreenState } from "../../sandbox/src/bridge/screen.ts";
import type { FrameStore } from "./frames.ts";
import type { Transition } from "../../sandbox/src/bridge/domain.ts";

export type ControllersConfig = {
	tickMs: number;
	/** At most two movement requests a second, one in flight. */
	movementMinIntervalMs: number;
	/** Movement looks in on cruise at most this often, counted from the later of its last review's start, the instruction's start and the switch to cruise. */
	reviewMinIntervalMs: number;
	guiMinIntervalMs: number;
	callLimitMs: number;
	backoffBaseMs: number;
	backoffMaxMs: number;
};

export const DEFAULT_CONTROLLERS: ControllersConfig = {
	tickMs: 100,
	movementMinIntervalMs: 500,
	reviewMinIntervalMs: 5000,
	guiMinIntervalMs: 400,
	callLimitMs: 8000,
	backoffBaseMs: 1000,
	backoffMaxMs: 30_000,
};

export type ControllersDeps = {
	controller: SessionController;
	hub: FrameHub;
	store: FrameStore;
	clock: Clock;
	/** Instinct, which updates the drive in cruise. */
	instinct: InstinctPolicy;
	/** Movement, which chooses each bounded action in careful. */
	movement: ControlPolicy;
	/** Movement looking in on cruise. It holds no input. */
	review: ReviewPolicy;
	gui: GuiPolicy;
	config?: ControllersConfig;
	apply: (transition: Transition | null) => Promise<void>;
	onError?: ErrorSink;
};

type Call = { decision: DecisionId; abort: AbortController };

/** What the packet says is held: the input's kind, and a drive's direction too, since a drive holds until it is replaced. */
const heldName = (intent: MotorIntent): string => (intent.kind === "drive" ? `drive ${intent.direction}` : intent.kind);

/**
 * Whether a request of instinct, movement or the GUI controller is still waiting for its reply. Such a call starts only when none is, so no two
 * ever run at once. Movement's review is not one of them: it runs beside instinct's call, and only the GUI controller waits for it.
 */
const callOut = (s: AgentSession): boolean => s.inflight.instinct !== null || s.inflight.movement !== null || s.inflight.gui !== null;

/**
 * Runs the controllers under the main model, and the timers that end an instruction. While the main model's instruction stands and the
 * screen is the game, the path of the action mode follows it: instinct in cruise, movement in careful, never the other. The GUI controller
 * works while it owns the input. They never both run. Each has at most one call unresolved, a newer frame replaces an older one, and a
 * failed call backs off. All of it is recorded in the session.
 */
export class Controllers {
	private readonly config: ControllersConfig;
	/** The world path's call. It stays until the call itself settles, even after the call limit gave up on it: abort is only a hint. */
	private worldCall: Call | null = null;
	/** The GUI controller's call. Like `worldCall` it stays until the call itself settles. */
	private guiCall: Call | null = null;
	/** Movement's review of cruise. Like `worldCall` it stays until the call itself settles. */
	private reviewCall: Call | null = null;
	private lastWorld = Number.NEGATIVE_INFINITY;
	private lastReview = Number.NEGATIVE_INFINITY;
	private lastReviewFrame: ObservationId | null = null;
	private modeSeen: ActionMode | null = null;
	/** When the tick first saw the action mode it sees now. */
	private modeSince = Number.NEGATIVE_INFINITY;
	private lastGui = Number.NEGATIVE_INFINITY;
	private lastFailureAt = Number.NEGATIVE_INFINITY;
	private lastWorldFrame: ObservationId | null = null;
	private progressReportedFor = -1;
	private readonly flights = new Set<Promise<void>>();

	constructor(private readonly deps: ControllersDeps) {
		this.config = deps.config ?? DEFAULT_CONTROLLERS;
	}

	abortAll(): void {
		this.abortWorld();
		this.guiCall?.abort.abort();
	}

	/** Asks the calls of instinct, movement and its review to give up, as a hint to save their cost. The GUI controller's call goes on. */
	abortWorld(): void {
		this.worldCall?.abort.abort();
		this.reviewCall?.abort.abort();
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
		this.watchMode(instant(clock.now()));
		await this.timers(instant(clock.now()));
		await this.launchWorld(instant(clock.now()));
		await this.launchReview(instant(clock.now()));
		await this.launchGui(instant(clock.now()));
	}

	private watchMode(now: Instant): void {
		const { actionMode } = this.deps.controller.state.control;

		if (actionMode === this.modeSeen) return;
		this.modeSeen = actionMode;
		this.modeSince = now;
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

		return { observation, safetyRevision, instructionRevision: control.instruction?.revision ?? null, fence: control.fence, path, actionMode: control.actionMode };
	}

	/** Starts the call of the path that follows the instruction in the current action mode, when its picture shows every input so far. */
	private async launchWorld(now: Instant): Promise<void> {
		const { controller, hub, store } = this.deps;
		const s = controller.state;
		const { control } = s;
		const path = worldPathOf(control.actionMode);

		if (this.worldCall !== null || control.owner !== "movement" || control.instruction === null || s.mode === "disconnected" || s.screen.kind !== "game") return;

		if (callOut(s)) return;

		if (liveActions(control).some((held) => held.action.path !== path)) return;

		if (now - this.lastWorld < this.config.movementMinIntervalMs || this.backedOff(now)) return;
		const frame = hub.latest();

		if (frame === null || frame.observation.id === this.lastWorldFrame) return;

		if (!pictureShowsInputs(s, frame.observation)) return;
		hub.track(control.instruction.anchor);
		const decision = decisionId(s.counters.decision + 1);
		let packet: ControlPacket | null = null;

		const started = await controller.dispatchFrom((state, at) => {
			const { instruction } = state.control;

			if (instruction === null || worldPathOf(state.control.actionMode) !== path || callOut(state) || state.counters.decision + 1 !== Number(decision.slice(1))) return null;
			packet = this.controlPacket(state, frame, at);

			return { kind: "decision-started", decision, basis: this.basisOf(path, frame.observation.id), observation: frame.observation };
		});

		if (started === null || packet === null) return;
		store.pin(frame.observation.image);
		this.lastWorld = now;
		this.lastWorldFrame = frame.observation.id;
		const abort = new AbortController();
		this.worldCall = { decision, abort };
		this.track(this.runWorld(decision, path, packet, abort));
	}

	/**
	 * Starts movement's review while cruise follows the instruction on the game screen, when its interval has passed. It runs beside instinct's
	 * call and does not wait for it. Like every request it starts on a picture that shows every input applied so far (control contract, rule 5).
	 */
	private async launchReview(now: Instant): Promise<void> {
		const { controller, hub, store } = this.deps;
		const s = controller.state;
		const { control } = s;

		if (this.reviewCall !== null || s.inflight.review !== null || control.actionMode !== "cruise" || control.owner !== "movement" || control.instruction === null) return;

		if (s.mode === "disconnected" || s.screen.kind !== "game") return;

		if (now - Math.max(this.lastReview, control.instruction.startedAt, this.modeSince) < this.config.reviewMinIntervalMs) return;
		const frame = hub.latest();

		if (frame === null || frame.observation.id === this.lastReviewFrame || !pictureShowsInputs(s, frame.observation)) return;
		const decision = decisionId(s.counters.decision + 1);
		let packet: ControlPacket | null = null;

		const started = await controller.dispatchFrom((state, at) => {
			if (state.control.actionMode !== "cruise" || state.control.instruction === null || state.inflight.review !== null || state.counters.decision + 1 !== Number(decision.slice(1))) return null;
			packet = { ...this.controlPacket(state, frame, at), damage: state.control.instruction.pendingReviewDamage, mindActions: [] };

			return { kind: "decision-started", decision, basis: this.basisOf("movement", frame.observation.id), observation: frame.observation };
		});

		if (started === null || packet === null) return;
		store.pin(frame.observation.image);
		this.lastReview = now;
		this.lastReviewFrame = frame.observation.id;
		const abort = new AbortController();
		this.reviewCall = { decision, abort };
		this.track(this.runReview(decision, packet, abort));
	}

	private async runReview(decision: DecisionId, packet: ControlPacket, abort: AbortController): Promise<void> {
		const call = this.deps.review.review(packet, abort.signal);

		const release = (): void => {
			if (this.reviewCall?.decision === decision) this.reviewCall = null;
		};

		this.track(call.then(release, release));
		const outcome = await this.race(call, abort);
		await outcome.match({
			ok: (result) => (result.kind === "keep" ? this.dispatch({ kind: "review-kept", decision }) : this.dispatch({ kind: "movement-switch", decision, mode: result.mode, why: result.why })),
			err: (error) => this.failed(decision, "review", error),
		});
	}

	private controlPacket(state: AgentSession, { observation, heightGrid, crosshair, entities }: HubFrame, at: Instant): ControlPacket {
		const running = liveActions(state.control)[0]?.action ?? null;

		return {
			image: observation.image,
			ageMs: Math.max(0, Math.round(at - observation.receivedAt + observation.captureAgeUpperMs)),
			instruction: state.control.instruction?.text ?? "",
			instructionRevision: state.control.instruction?.revision ?? null,
			input: { running: running === null ? null : heldName(running.proposal.intent), remainingMs: running === null ? null : Math.max(0, Math.round(running.validUntil - at)) },
			outcomes: state.recent.slice(-2),
			screen: state.screen.kind,
			damage: state.control.instruction?.pendingDamage ?? null,
			mindActions: state.control.instruction?.pendingMindActions ?? [],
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

	private runWorld(decision: DecisionId, path: WorldPath, packet: ControlPacket, abort: AbortController): Promise<void> {
		const { signal } = abort;

		if (path === "instinct") return this.settleWorld(decision, path, this.deps.instinct.propose(packet, signal), abort, (result) => this.answered(decision, path, result));

		return this.settleWorld(decision, path, this.deps.movement.propose(packet, signal), abort, (result) =>
			result.kind === "switch" ? this.dispatch({ kind: "movement-switch", decision, mode: result.mode, why: result.why }) : this.answered(decision, path, result),
		);
	}

	private async settleWorld<R extends PolicyResult>(decision: DecisionId, path: WorldPath, call: Promise<Result<R, DecisionError>>, abort: AbortController, answer: (result: R) => Promise<void>): Promise<void> {
		const release = (): void => {
			if (this.worldCall?.decision === decision) this.worldCall = null;
		};

		this.track(call.then(release, release));
		const outcome = await this.race(call, abort);
		await outcome.match({
			ok: answer,
			err: (error) => this.failed(decision, path, error),
		});
	}

	private async answered(decision: DecisionId, path: WorldPath, result: InstinctResult): Promise<void> {
		switch (result.kind) {
			case "act":
				return this.dispatch({ kind: "decision-returned", decision, path, proposal: result.proposal });
			case "hand-back":
				return this.dispatch({ kind: "hand-back", decision, path, reason: result.reason, why: result.why });
		}
	}

	private async failed(decision: DecisionId, path: ControllerPath, error: DecisionError): Promise<void> {
		if (path !== "review") this.lastFailureAt = this.deps.clock.now();
		const why: DecisionFailure = error.why;
		await this.dispatch({ kind: "decision-failed", decision, path, why, detail: why === "aborted" ? null : text(error.message, 200) });
	}

	private async launchGui(now: Instant): Promise<void> {
		const { controller, hub, store } = this.deps;
		const s = controller.state;
		const { control } = s;

		if (this.guiCall !== null || this.worldCall !== null || this.reviewCall !== null || control.owner !== "gui" || callOut(s) || s.inflight.review !== null) return;

		if (s.mode === "paused" || s.mode === "stopped") return;

		if (liveActions(control).length > 0) return;

		if (now - this.lastGui < this.config.guiMinIntervalMs || this.backedOff(now)) return;
		const frame = hub.latest();

		if (frame === null || !pictureShowsInputs(s, frame.observation)) return;
		const decision = decisionId(s.counters.decision + 1);
		let packet: GuiPacket | null = null;

		const started = await controller.dispatchFrom((state, at) => {
			if (state.control.owner !== "gui" || callOut(state) || state.inflight.review !== null || state.counters.decision + 1 !== Number(decision.slice(1))) return null;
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
		this.track(this.runGui(decision, packet, abort));
	}

	private async runGui(decision: DecisionId, packet: GuiPacket, abort: AbortController): Promise<void> {
		const call = this.deps.gui.propose(packet, abort.signal);

		const release = (): void => {
			if (this.guiCall?.decision === decision) this.guiCall = null;
		};

		this.track(call.then(release, release));
		const outcome = await this.race(call, abort);
		await outcome.match({
			ok: (answer) =>
				answer.kind === "act"
					? this.dispatch({ kind: "decision-returned", decision, path: "gui", proposal: answer.proposal })
					: this.dispatch({ kind: "gui-finished", decision, outcome: answer.outcome, ok: answer.ok }),
			err: (error) => this.failed(decision, "gui", error),
		});
	}
}
