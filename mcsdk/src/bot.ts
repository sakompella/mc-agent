import { Result } from "better-result";
import { changesBetween, type Seen } from "./changes.ts";
import type { After, Applied, Bot, BotResult, ClickArgs, Core, HelperRead, InteractInput, Observation, Outcome } from "./public.ts";

const ALL_READS: readonly HelperRead[] = ["crosshair", "heightGrid", "entities"];

const withoutPixels = ({ png: _png, ...seen }: Observation): Seen => seen;

/** `mcsdk.bot`, built on `core` alone: each action observes before its input and once a frame shows it, and its `after` holds what that frame shows and what changed. */
export const botMember = (core: Core): Bot => {
	let reads = ALL_READS;

	/** The newest frame with every helper read the run has on, which the first `ReadOff`s narrow to. */
	const seen = async (): Promise<Outcome<Seen>> => {
		for (;;) {
			const observed = await core.observe({ reads: [...reads] });

			if (observed.isOk() || observed.error.kind !== "ReadOff") return observed.map(withoutPixels);
			const off = observed.error.read;

			reads = reads.filter((read) => read !== off);
		}
	};

	const afterOf = async (before: Seen, applied: Applied): Promise<Outcome<After>> =>
		(await seen()).map((now) => {
			const after: After = { frame: now.frame, state: now, changed: changesBetween(before, now) };

			if (applied.moved !== undefined) after.moved = applied.moved;

			if (applied.blocked !== undefined) after.blocked = applied.blocked;

			return after;
		});

	const act = async (send: () => Promise<Outcome<Applied>>): Promise<Outcome<BotResult<Applied>>> => {
		const before = await seen();

		if (before.isErr()) return Result.err(before.error);

		return (await send()).map((applied) => ({ ...applied, after: afterOf(before.value, applied) }));
	};

	return Object.freeze({
		observe: async () => (await seen()).map((now) => ({ frame: now.frame, state: now })),
		move: (args) => act(() => core.move(args)),
		look: (args) => act(() => core.look(args)),
		aim: (args) => act(() => core.aim(args)),
		interact: (input: InteractInput) => act(() => core.interact(input)),
		gui: Object.freeze({ click: (args: ClickArgs) => act(() => core.gui.click(args)) }),
	});
};
