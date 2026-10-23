import type { AiError, AiOutcome, Decision } from "./ai.ts";
import type { Core, Mcsdk } from "./client.ts";
import type { MoveArgs, PlumbingError } from "./types.ts";

export type ReflexArgs = { instruction: string; model?: string; maxMs: number; signal?: AbortSignal };

export type ReflexEnd = { ended: "handed-back"; reason: string } | { ended: "expired" } | { ended: "cancelled" };

export type ReflexOutcome = { ok: true; value: ReflexEnd } | { ok: false; error: PlumbingError | AiError };

type Movement = { failure: PlumbingError | null };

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
export const reflexMember = (core: Core, decision: Mcsdk["decision"]) => ({
	run: async ({ instruction, model = "instinct", maxMs, signal }: ReflexArgs): Promise<ReflexOutcome> => {
		if (instruction.trim() === "" || !Number.isSafeInteger(maxMs) || maxMs < 0) return { ok: false, error: { kind: "BadArgument", message: "instruction must not be blank and maxMs must be a nonnegative safe integer" } };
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
				const moved = await core.move({ forward: drive.forward, strafe: drive.strafe, jump: drive.jump, gait: "walk", durationMs: Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now()))) });

				if (!moved.ok) {
					movement.failure = moved.error;

					return;
				}

				if (moved.value.ended !== "duration") return;
			}
		};

		try {
			while (performance.now() < deadline && !signal?.aborted) {
				if (movement.failure !== null) return movement.failure.kind === "NoControl" || movement.failure.kind === "Cancelled" ? { ok: true, value: { ended: "cancelled" } } : { ok: false, error: movement.failure };
				const status = await bounded(core.control.status());

				if ("ended" in status) return { ok: true, value: status };

				if (!status.ok) return status;

				if (!status.value.held) return { ok: true, value: { ended: "cancelled" } };
				const observation = await bounded(core.observe());

				if ("ended" in observation) return { ok: true, value: observation };

				if (!observation.ok) return observation;
				const { screen, hud, frame } = observation.value;

				if (screen?.kind !== "game") return { ok: true, value: { ended: "handed-back", reason: `the ${screen?.kind ?? "unknown"} screen is open` } };
				const answer: AiOutcome<Decision<typeof choices>> | ReflexEnd = await bounded(decision.query({ model, prompt: `Which control best follows the instruction in this picture?\nInstruction: ${instruction}\nScreen: ${screen.kind}\nHUD: ${JSON.stringify(hud)}\nHeld drive: ${JSON.stringify(drive)}`, images: [frame], choices }));

				if ("ended" in answer) return { ok: true, value: answer };

				if (!answer.ok) return answer;

				if (performance.now() >= deadline || signal?.aborted) break;
				const action: Action = actions[answer.value.choice];

				if (action.kind === "hand-back") return { ok: true, value: { ended: "handed-back", reason: action.reason } };

				if (action.kind === "drive" && (drive === null || action.forward !== drive.forward || action.strafe !== drive.strafe || action.jump !== drive.jump)) {
					generation++;
					drive = action;
					const stopped = await core.stop();

					if (!stopped.ok) return stopped;
					await held;
					held = renew(generation);
				} else if (action.kind === "look") {
					const looked = await bounded(core.look({ yaw: action.yaw, pitch: 0 }));

					if ("ended" in looked) return { ok: true, value: looked };

					if (!looked.ok) return looked;
				} else if (action.kind === "stop") {
					drive = null;
					const stopped = await core.stop();

					if (!stopped.ok) return stopped;
				}

				await bounded(new Promise<void>((resolve) => setTimeout(resolve, 500)));
			}

			return { ok: true, value: { ended: signal?.aborted ? "cancelled" : "expired" } };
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
