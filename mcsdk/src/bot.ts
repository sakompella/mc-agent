import { Result } from "better-result";
import { changesBetween, type Seen } from "./changes.ts";
import { fairState } from "./state.ts";
import type { After, Applied, Bot, BotResult, ClickArgs, Core, Held, HelperRead, InteractInput, Observation, Outcome, Settled } from "./public.ts";

const ALL_READS: readonly HelperRead[] = ["crosshair", "heightGrid", "entities"];

const withoutPixels = ({ png: _png, ...seen }: Observation): Seen => seen;

const NOT_HELD: Promise<Outcome<Settled>> = Promise.resolve(Result.ok({}));

/** `mcsdk.bot`, built on `core` alone: each action observes before its input and once a frame shows it, and its `after` holds what that frame shows and what changed. */
export const botMember = (core: Core): Bot => {
	let reads = ALL_READS;

	/** The newest frame with every helper read the run has on, which the first `ReadOff`s narrow to. */
	const observe = async (): Promise<Outcome<Observation>> => {
		for (;;) {
			const observed = await core.observe({ reads: [...reads] });

			if (observed.isOk() || observed.error.kind !== "ReadOff") return observed;
			const off = observed.error.read;

			reads = reads.filter((read) => read !== off);
		}
	};

	const afterOf = async (before: Seen, settled: Promise<Outcome<Settled>>): Promise<Outcome<After>> => {
		const measured = await settled;

		if (measured.isErr()) return Result.err(measured.error);

		return (await observe()).map((now) => ({ frame: now.frame, state: fairState(now), changed: changesBetween(before, withoutPixels(now)), ...measured.value }));
	};

	const act = async <T extends Applied | Held>(send: () => Promise<Outcome<T>>): Promise<Outcome<BotResult<T>>> => {
		const before = await observe();

		if (before.isErr()) return Result.err(before.error);

		return (await send()).map((acted) => ({ ...acted, after: afterOf(withoutPixels(before.value), "settled" in acted ? acted.settled : NOT_HELD) }));
	};

	return Object.freeze({
		observe: async () => (await observe()).map((now) => ({ frame: now.frame, state: fairState(now) })),
		move: (args) => act(() => core.move(args)),
		look: (args) => act(() => core.look(args)),
		aim: (args) => act(() => core.aim(args)),
		// SAFETY: `core.interact` answers a held button with `Held` and a click or a key with `Applied`, the type `interact` gives each input.
		interact: (input: InteractInput) => act(() => core.interact(input)) as never,
		gui: Object.freeze({ click: (args: ClickArgs) => act(() => core.gui.click(args)) }),
	});
};
