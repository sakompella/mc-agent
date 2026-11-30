import type { Clock } from "./bridge/clock.ts";
import type { ControlLoss, GamePort } from "./bridge/port.ts";
import { controlOutages, type GiveUp } from "./control-outage.ts";
import type { Game } from "./game.ts";
import { appendPauseLine } from "./rate-limits.ts";
import type { RunPauseSwitch } from "./run-pause.ts";
import type { Json } from "./trace.ts";

const GIVE_UP_WHY: Record<GiveUp, string> = {
	limit: "not taken back in time",
	foreign: "another sender holds the bridge",
	keeper: "its lease keeper failed",
	unheld: "input could not be held back",
	closed: "game input closed",
};

/** A control outage the run gave up on, which fails it. */
export type ControlLost = ControlLoss & { pausedMs: number; gaveUp: GiveUp };

/** The failure of a run that gave up on taking its lost control session back. */
export const controlLostMessage = (loss: ControlLost): string => `bridge control session lost: ${loss.reason}; ${GIVE_UP_WHY[loss.gaveUp]} after ${loss.pausedMs} ms`;

/** Why input is held back: a rate-limit wait or a control outage. */
type HoldReason = "rate-limit" | "control";

/** Holds game input back for a reason, and answers whether it is held back; releases it for that reason. */
export type InputHold = { hold: (why: HoldReason) => Promise<boolean>; release: (why: HoldReason) => Promise<void> };

/**
 * The hold on the run's game input: the run is paused while a rate-limit wait or a control outage, or both, go on. The first hold pauses control through the broker (`pauseControl`, which answers
 * whether it did) and then `pause`; the last release resumes both. Changes are made one at a time, in order.
 */
export const openInputHold = (pause: RunPauseSwitch, pauseControl: () => Promise<boolean>, resumeControl: () => Promise<void>): InputHold => {
	const holding = new Set<HoldReason>();
	let holdSteps: Promise<unknown> = Promise.resolve();

	const inTurn = <T>(step: () => Promise<T>): Promise<T> => {
		const next = holdSteps.then(step);
		holdSteps = next.catch(() => undefined);

		return next;
	};

	return {
		hold: (why) =>
			inTurn(async () => {
				if (holding.size === 0) {
					if (!(await pauseControl())) return false;
					pause.pause();
				}

				holding.add(why);

				return true;
			}),
		release: (why) =>
			inTurn(async () => {
				if (!holding.delete(why) || holding.size > 0) return;
				await resumeControl();
				pause.resume();
			}),
	};
};

/** What the control outages' wiring needs of the runtime. */
export type OutageWiring = {
	clock: Clock;
	port: GamePort;
	game: Game;
	/** The pause lines the evaluator follows (`RunLayout["rateLimits"]`). */
	pauseLines: string;
	hold: InputHold;
	controlOutageMs?: number;
	/** Whether game input is closed for the rest of the run. */
	inputClosed: () => boolean;
	stopping: () => boolean;
	stopped: () => boolean;
	/** Hears that the control session was taken back, under a new session. */
	retaken: () => void;
	/** Writes a runtime event at a time on the run's clock into the trace. */
	traceEvent: (name: string, at: number, status: "ok" | "error", attrs: Record<string, Json>) => void;
	/** A time on the run's clock as a UTC timestamp. */
	utc: (at: number) => string;
	/** Hears the outage the run gave up on, which fails it. */
	gaveUp: (loss: ControlLost) => void;
};

/**
 * Wires the bridge's control losses to the run's control outages (`control-outage.ts`): each loss is traced and, unless input is closed, held through until control is taken back or given up on;
 * each outage's start, end or give-up is a pause line.
 */
export const wireControlOutages = (wiring: OutageWiring): void => {
	const { game, pauseLines, utc } = wiring;

	const outages = controlOutages(
		wiring.clock,
		{
			hold: () => wiring.hold.hold("control"),
			release: () => wiring.hold.release("control"),
			retake: async (loss) => {
				const taken = await game.retake(loss.session);

				if (taken.isErr()) return "failed";

				if (taken.value === "taken") wiring.retaken();

				return taken.value;
			},
			closed: () => wiring.inputClosed() || wiring.stopping(),
			began: (loss) => appendPauseLine(pauseLines, { kind: "control-lost", reason: loss.reason, session: loss.session, expires_at: loss.expiresAt === null ? null : utc(loss.expiresAt) }),
			regained: (loss, pausedMs) => {
				appendPauseLine(pauseLines, { kind: "control-regained", paused_ms: Math.round(pausedMs) });

				if (!wiring.stopping()) wiring.traceEvent("control.regained", wiring.clock.now(), "ok", { lostAt: utc(loss.at), pausedMs: Math.round(pausedMs), session: game.controlSession });
			},
			gaveUp: (loss, pausedMs, why) => {
				if (why !== "unheld" && why !== "keeper") appendPauseLine(pauseLines, { kind: "control-give-up", paused_ms: Math.round(pausedMs) });

				if (why === "closed") return;
				wiring.gaveUp({ ...loss, pausedMs: Math.round(pausedMs), gaveUp: why });
			},
		},
		wiring.controlOutageMs,
	);

	wiring.port.listenControlLoss?.((loss) => {
		if (wiring.stopped()) return;
		wiring.traceEvent("control.lost", loss.at, "error", { ...loss, afterInputClosed: wiring.inputClosed() });

		if (!wiring.inputClosed()) void outages.lost(loss);
	});
};
