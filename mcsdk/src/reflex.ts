import { Result } from "better-result";
import type { Core, Mcsdk, MoveArgs, PlumbingError } from "./public.ts";
import type { AiError, Reflex, ReflexArgs, ReflexEnd, ReflexOutcome } from "./public-ai.ts";

type Movement = { failure: PlumbingError | null };

/** The longest move the broker takes: a drive longer than this is renewed by the next one. */
const MAX_MOVE_MS = 30_000;

type Drive = { kind: "drive"; forward: MoveArgs["forward"]; strafe: MoveArgs["strafe"]; jump?: boolean };

type Action = Drive | { kind: "look"; yaw: number } | { kind: "stop" } | { kind: "hand-back"; reason: string };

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

/** How a reflex ends on the failure of a call that needs control (its drive, a look or a stop): `cancelled` when its control went, else with the failure. */
const failedEnd = (failure: PlumbingError): ReflexOutcome =>
	failure.kind === "NoControl" || failure.kind === "Preempted" || failure.kind === "Cancelled" ? Result.ok({ ended: "cancelled" }) : Result.err(failure);

const sameDrive = (action: Drive, drive: Drive | null): boolean => drive !== null && action.forward === drive.forward && action.strafe === drive.strafe && action.jump === drive.jump;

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

		/** `call` raced against the reflex's end: its value, or as the error what the reflex ends with, the end if it came first or else the call's error. */
		const within = async <T>(call: Promise<Result<T, PlumbingError | AiError>>): Promise<Result<T, ReflexOutcome>> => {
			const settled = await bounded(call);

			if ("ended" in settled) return Result.err(Result.ok(settled));

			return settled.isErr() ? Result.err(Result.err(settled.error)) : Result.ok(settled.value);
		};

		const over = (): boolean => performance.now() >= deadline || signal?.aborted === true;
		let drive: Drive | null = null;
		const movement: Movement = { failure: null };
		let running = true;
		let generation = 0;
		let held: Promise<void> = Promise.resolve();

		const renew = async (version: number): Promise<void> => {
			while (version === generation && running && drive !== null && !over()) {
				const durationMs = Math.max(1, Math.min(MAX_MOVE_MS, Math.ceil(deadline - performance.now())));
				const moved = await core.move({ forward: drive.forward, strafe: drive.strafe, jump: drive.jump, gait: "walk", durationMs });

				if (moved.isErr()) {
					movement.failure = moved.error;

					return;
				}

				if (moved.value.ended !== "duration" || durationMs < MAX_MOVE_MS) return;
			}
		};

		/** The action the model picks for the newest frame while this program holds control, or what the reflex ends with: control gone, another screen open, or a failed call. */
		const decide = async (): Promise<Result<Action, ReflexOutcome>> => {
			const status = await within(core.control.status());

			if (status.isErr()) return status;

			if (!status.value.held) return Result.err(Result.ok({ ended: "cancelled" }));
			const observation = await within(core.observe());

			if (observation.isErr()) return observation;
			const { screen, hud, frame } = observation.value;

			if (screen?.kind !== "game") return Result.err(Result.ok({ ended: "handed-back", reason: `the ${screen?.kind ?? "unknown"} screen is open` }));

			const answer = await within(
				ai.decide({
					model,
					prompt: `Which control best follows the instruction in this picture?\nInstruction: ${instruction}\nScreen: ${screen.kind}\nHUD: ${JSON.stringify(hud)}\nHeld drive: ${JSON.stringify(drive)}`,
					images: [frame],
					choices,
				}),
			);

			return answer.map(({ choice }): Action => actions[choice]);
		};

		/** Does `action`: hands back, starts a new drive, turns or stops; what the reflex ends with, or null to go on. */
		const act = async (action: Action): Promise<ReflexOutcome | null> => {
			if (action.kind === "hand-back") return Result.ok({ ended: "handed-back", reason: action.reason });

			if (action.kind === "drive" && !sameDrive(action, drive)) {
				generation++;
				drive = action;
				const stopped = await core.stop();

				if (stopped.isErr()) return failedEnd(stopped.error);
				await held;
				held = renew(generation);
			} else if (action.kind === "look") {
				const looked = await bounded(core.look({ yaw: action.yaw, pitch: 0 }));

				if ("ended" in looked) return Result.ok(looked);

				if (looked.isErr()) return failedEnd(looked.error);
			} else if (action.kind === "stop") {
				drive = null;
				const stopped = await core.stop();

				if (stopped.isErr()) return failedEnd(stopped.error);
			}

			return null;
		};

		try {
			while (!over()) {
				if (movement.failure !== null) return failedEnd(movement.failure);
				const action = await decide();

				if (action.isErr()) return action.error;

				if (over()) break;
				const ended = await act(action.value);

				if (ended !== null) return ended;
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
