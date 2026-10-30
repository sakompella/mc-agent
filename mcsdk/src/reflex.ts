import { Result } from "better-result";
import type { Core, Mcsdk, Reflex, ReflexArgs, ReflexEnd, ReflexOutcome, AiOutcome, Decision, MoveArgs, PlumbingError } from "./public.ts";

type Movement = { failure: PlumbingError | null };

/** The longest move the broker takes: a drive longer than this is renewed by the next one. */
const MAX_MOVE_MS = 30_000;

type Action = { kind: "drive"; forward: MoveArgs["forward"]; strafe: MoveArgs["strafe"]; jump?: boolean } | { kind: "look"; yaw: number } | { kind: "stop" } | { kind: "hand-back"; reason: string };

const actions = {
	"forward-short": { kind: "drive", forward: 1, strafe: 0 },
	"forward-medium": { kind: "drive", forward: 1, strafe: 0 },
	"jump-forward": { kind: "drive", forward: 1, strafe: 0, jump: true },
	"back-short": { kind: "drive", forward: -1, strafe: 0 },
	"strafe-left-short": { kind: "drive", forward: 0, strafe: -1 },
	"strafe-right-short": { kind: "drive", forward: 0, strafe: 1 },
	"look-left-small": { kind: "look", yaw: -15 },
	"look-right-small": { kind: "look", yaw: 15 },
	stop: { kind: "stop" },
	"not-movement": { kind: "hand-back", reason: "not-movement" },
	"ask-main": { kind: "hand-back", reason: "unsure" },
} satisfies Record<string, Action>;

const choices = {
	"forward-short": "Walk straight ahead",
	"forward-medium": "Walk straight ahead; the way is clearly open",
	"jump-forward": "Walk straight ahead while jumping, to climb up a step or rise through water",
	"back-short": "Walk back away from what is ahead",
	"strafe-left-short": "Sidestep left without turning the camera",
	"strafe-right-short": "Sidestep right without turning the camera",
	"look-left-small": "Turn the camera a little to the left",
	"look-right-small": "Turn the camera a little to the right",
	stop: "Stay in place",
	"not-movement": "This is not a movement situation: a menu, an item or a block needs handling, not walking",
	"ask-main": "The picture is unclear, or the instruction no longer fits it. Ask the main model",
} satisfies Record<keyof typeof actions, string>;

/** Instinct on the same calls as agent code. It never takes control or retries a failed call. */
export const reflexMember = (core: Core, ai: Pick<Mcsdk["ai"], "decide">): Reflex => ({
	run: async ({ instruction, model = "decision", maxMs, signal }: ReflexArgs): Promise<ReflexOutcome> => {
		if (instruction.trim() === "" || !Number.isSafeInteger(maxMs) || maxMs < 0)
			return Result.err({ kind: "BadArgument", message: "instruction must not be blank and maxMs must be a nonnegative safe integer" });
		const deadline = performance.now() + maxMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let cancel: (() => void) | undefined;

		const ending = new Promise<ReflexEnd>((resolve) => {
			const expire = (): void => {
				const left = deadline - performance.now();

				if (left <= 0) resolve({ ended: "expired" });
				else timer = setTimeout(expire, Math.min(left, 2_147_483_647));
			};

			expire();
			cancel = () => resolve({ ended: "cancelled" });
			signal?.addEventListener("abort", cancel, { once: true });

			if (signal?.aborted) cancel();
		});

		const bounded = async <T>(call: Promise<T>): Promise<T | ReflexEnd> => Promise.race([call, ending]);
		let drive: Extract<Action, { kind: "drive" }> | null = null;
		const movement: Movement = { failure: null };
		let running = true;
		let generation = 0;
		let held: Promise<void> = Promise.resolve();

		const renew = async (version: number): Promise<void> => {
			while (version === generation && running && drive !== null && performance.now() < deadline && !signal?.aborted) {
				const durationMs = Math.max(1, Math.min(MAX_MOVE_MS, Math.ceil(deadline - performance.now())));
				const moved = await core.move({ forward: drive.forward, strafe: drive.strafe, jump: drive.jump, gait: "walk", durationMs });

				if (moved.isErr()) {
					movement.failure = moved.error;

					return;
				}

				if (moved.value.ended !== "duration" || durationMs < MAX_MOVE_MS) return;
			}
		};

		try {
			while (performance.now() < deadline && !signal?.aborted) {
				if (movement.failure !== null)
					return movement.failure.kind === "NoControl" || movement.failure.kind === "Preempted" || movement.failure.kind === "Cancelled"
						? Result.ok({ ended: "cancelled" })
						: Result.err(movement.failure);
				const status = await bounded(core.control.status());

				if ("ended" in status) return Result.ok(status);

				if (status.isErr()) return Result.err(status.error);

				if (!status.value.held) return Result.ok({ ended: "cancelled" });
				const observation = await bounded(core.observe());

				if ("ended" in observation) return Result.ok(observation);

				if (observation.isErr()) return Result.err(observation.error);
				const { screen, hud, frame } = observation.value;

				if (screen?.kind !== "game") return Result.ok({ ended: "handed-back", reason: `the ${screen?.kind ?? "unknown"} screen is open` });

				const answer: AiOutcome<Decision<typeof choices>> | ReflexEnd = await bounded(
					ai.decide({
						model,
						prompt: `Which control best follows the instruction in this picture?\nInstruction: ${instruction}\nScreen: ${screen.kind}\nHUD: ${JSON.stringify(hud)}\nHeld drive: ${JSON.stringify(drive)}`,
						images: [frame],
						choices,
					}),
				);

				if ("ended" in answer) return Result.ok(answer);

				if (answer.isErr()) return Result.err(answer.error);

				if (performance.now() >= deadline || signal?.aborted) break;
				const action: Action = actions[answer.value.choice];

				if (action.kind === "hand-back") return Result.ok({ ended: "handed-back", reason: action.reason });

				if (action.kind === "drive" && (drive === null || action.forward !== drive.forward || action.strafe !== drive.strafe || action.jump !== drive.jump)) {
					generation++;
					drive = action;
					const stopped = await core.stop();

					if (stopped.isErr()) return Result.err(stopped.error);
					await held;
					held = renew(generation);
				} else if (action.kind === "look") {
					const looked = await bounded(core.look({ yaw: action.yaw, pitch: 0 }));

					if ("ended" in looked) return Result.ok(looked);

					if (looked.isErr()) return Result.err(looked.error);
				} else if (action.kind === "stop") {
					drive = null;
					const stopped = await core.stop();

					if (stopped.isErr()) return Result.err(stopped.error);
				}

				await bounded(new Promise<void>((resolve) => setTimeout(resolve, 500)));
			}

			return Result.ok({ ended: signal?.aborted ? "cancelled" : "expired" });
		} finally {
			running = false;
			drive = null;
			clearTimeout(timer);

			if (cancel !== undefined) signal?.removeEventListener("abort", cancel);
			await core.stop();
			await held;
		}
	},
});
