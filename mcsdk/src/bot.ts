import { Result } from "better-result";
import { craftCall, eatCall, equipCall, findSlotsCall, holdCall, mineCall, moveItemCall, quickMoveCall, walkCall } from "./calls.ts";
import { changesBetween, type Seen } from "./changes.ts";
import { craft, equip, findSlots, moveItem, quickMove, wrongScreen } from "./menus.ts";
import { fairState } from "./state.ts";
import { heldStep, PICKUP_MS, seenOf, type StepKit } from "./steps.ts";
import type {
	After,
	Applied,
	Bot,
	BotError,
	BotOutcome,
	BotResult,
	ClickArgs,
	Core,
	Crosshair,
	Held,
	HelperRead,
	InteractInput,
	Log,
	MoveKeys,
	Observation,
	Outcome,
	Settled,
	StepOptions,
	StepResult,
	WalkKeys,
} from "./public.ts";

const ALL_READS: readonly HelperRead[] = ["crosshair", "heightGrid", "entities", "itemNames"];

const withoutPixels: (observation: Observation) => Seen = seenOf;

/** `mine`'s and `eat`'s `maxMs` when the caller gives none. */
const MINE_MS = 10_000;

const EAT_MS = 3000;

/** A `Busy` error's `reason` as a trace field. */
const reasonOf = (error: BotError): { reason?: string } => (error.kind === "Busy" && error.reason !== undefined ? { reason: error.reason } : {});

const NOT_HELD: Promise<Outcome<Settled>> = Promise.resolve(Result.ok({}));

/** Whether the crosshair `from` one frame `to` another has left the block it was on: it names another block or nothing, or the block is out of reach. Its distance in whole blocks changing within reach does not say so. */
const leftTheBlock = (from: Crosshair, to: Crosshair): boolean =>
	from.kind !== to.kind || (from.kind === "target" && to.kind === "target" && (from.name !== to.name || (from.inReach === true && to.inReach === false)));

/** The keys of a held move with `forward` and `strafe` 0 unless given. */
const keysOf = ({ forward = 0, strafe = 0, gait, jump }: WalkKeys): MoveKeys => {
	const keys: MoveKeys = { forward, strafe };

	if (gait !== undefined) keys.gait = gait;

	if (jump !== undefined) keys.jump = jump;

	return keys;
};

/** `mcsdk.bot`, built on `core` alone: each action observes before its input and once a frame shows it, and its `after` holds what that frame shows and what changed. Each step also writes one `bot.STEP` line to the run's trace through `log`. */
export const botMember = (core: Core, log: Log): Bot => {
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

		return (await observe()).map((now) => ({
			frame: now.frame,
			state: fairState(now),
			changed: changesBetween(before, withoutPixels(now)),
			moved: measured.value.moved ?? null,
			blocked: measured.value.blocked ?? null,
		}));
	};

	const act = async <T extends Applied | Held>(send: () => Promise<Outcome<T>>): Promise<Outcome<BotResult<T>>> => {
		const before = await observe();

		if (before.isErr()) return Result.err(before.error);

		return (await send()).map((acted) => ({ ...acted, after: afterOf(withoutPixels(before.value), "settled" in acted ? acted.settled : NOT_HELD) }));
	};

	const kit: StepKit = { core, observe };

	/** Holds attack on what the crosshair meets within reach until the crosshair names another block or nothing or the target leaves reach, and waits for the drop. */
	const mine = async (...given: unknown[]): Promise<BotOutcome<StepResult>> => {
		const called = mineCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { maxMs = MINE_MS, pickupMs = PICKUP_MS, guards } = called.value;
		const observed = await observe();

		if (observed.isErr()) return Result.err(observed.error);
		const before = observed.value;
		const target = before.crosshair;

		if (before.screen?.kind !== "game") return Result.err(wrongScreen(before, "mine works from the game screen"));

		if (target == null || target.kind !== "target" || target.inReach === false)
			return Result.err({ kind: "NoTarget", phase: "validation", message: target == null ? "the run has the crosshair read off, or it gave nothing" : "nothing within reach is under the crosshair" });

		return heldStep(kit, before, { button: "attack", pickupMs }, { maxMs, guards, until: ({ changed }) => changed.crosshair !== null && leftTheBlock(changed.crosshair.from, changed.crosshair.to) });
	};

	/** Equips `name` unless it is selected, then holds use until hunger rises or the selected stack of `name` shrinks. */
	const eat = async (...given: unknown[]): Promise<BotOutcome<StepResult>> => {
		const called = eatCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { name, options } = called.value;
		const { maxMs = EAT_MS, guards } = options;
		const observed = await observe();

		if (observed.isErr()) return Result.err(observed.error);
		const hotbar = observed.value.hotbar;

		if (hotbar?.slots[hotbar.selected]?.name !== name) {
			const equipped = await equip(kit, name, guards);

			if (equipped.isErr()) return equipped;
			const after = await equipped.value.after;

			if (after.isErr() || after.value.endedBy !== "done") return equipped;
		}

		const ready = await observe();

		if (ready.isErr()) return Result.err(ready.error);
		const slot = ready.value.hotbar?.selected;

		return heldStep(
			kit,
			ready.value,
			{ button: "use" },
			{
				maxMs,
				guards,
				until: ({ changed }) =>
					(changed.hunger !== null && changed.hunger.to > changed.hunger.from) || changed.hotbar.some((count) => count.slot === slot && count.item === name && count.to < count.from),
			},
		);
	};

	/** Observes, then holds `drive` from that frame. */
	const held = async (drive: Parameters<typeof heldStep>[2], options: StepOptions): Promise<BotOutcome<StepResult>> => {
		const before = await observe();

		return before.isErr() ? Result.err(before.error) : heldStep(kit, before.value, drive, options);
	};

	/** `walk`, which takes the move keys and the step's options as one object. */
	const walk = async (...given: unknown[]): Promise<BotOutcome<StepResult>> => {
		const called = walkCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { until, maxMs, guards, ...rest } = called.value;
		const keys = keysOf(rest);

		return held({ keys, walks: keys.forward !== 0 || keys.strafe !== 0 }, { until, maxMs, guards });
	};

	/** `hold`: a button or move keys, then the step's options. */
	const hold = async (...given: unknown[]): Promise<BotOutcome<StepResult>> => {
		const called = holdCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { action, options } = called.value;

		return held(action === "attack" || action === "use" ? { button: action } : { keys: keysOf(action), walks: false }, options);
	};

	/**
	 * Writes the trace line of one step call: `bot.NAME` with `endedBy`, or the refusal's or plumbing error's `kind` as `refused`, or `failed` for an error after the first input, with a `Busy`'s `reason`.
	 * A refusal is written before the call resolves, an ended step once its `after` did, so awaiting `after` leaves its line in the trace. A line the log refuses is dropped.
	 */
	const traced =
		<A extends unknown[], T extends { after: Promise<Outcome<{ endedBy: string }>> }>(name: string, step: (...args: A) => Promise<BotOutcome<T>>) =>
		async (...args: A): Promise<BotOutcome<T>> => {
			const stepped = await step(...args);

			if (stepped.isErr()) {
				await log.info(`bot.${name}`, { refused: stepped.error.kind, ...reasonOf(stepped.error) });

				return stepped;
			}

			const after = stepped.value.after.then(async (ended) => {
				await log.info(`bot.${name}`, ended.isOk() ? { endedBy: ended.value.endedBy } : { failed: ended.error.kind, ...reasonOf(ended.error) });

				return ended;
			});

			return Result.ok({ ...stepped.value, after });
		};

	return Object.freeze({
		observe: async () => (await observe()).map((now) => ({ frame: now.frame, state: fairState(now) })),
		move: (args) => act(() => core.move(args)),
		look: (args) => act(() => core.look(args)),
		aim: (args) => act(() => core.aim(args)),
		// SAFETY: `core.interact` answers a held button with `Held` and a click or a key with `Applied`, the type `interact` gives each input.
		interact: (input: InteractInput) => act(() => core.interact(input)) as never,
		gui: Object.freeze({ click: (args: ClickArgs) => act(() => core.gui.click(args)) }),
		hold: traced("hold", hold),
		mine: traced("mine", mine),
		walk: traced("walk", walk),
		equip: traced("equip", async (...given: unknown[]) => {
			const called = equipCall(given);

			return called.isErr() ? Result.err(called.error) : equip(kit, called.value.name, called.value.options.guards);
		}),
		eat: traced("eat", eat),
		findSlots: async (...given: unknown[]) => {
			const called = findSlotsCall(given);

			if (called.isErr()) return Result.err(called.error);
			const found = await findSlots(kit, called.value);

			await log.info("bot.findSlots", found.isOk() ? { found: found.value.length } : { refused: found.error.kind });

			return found;
		},
		moveItem: traced("moveItem", async (...given: unknown[]) => {
			const called = moveItemCall(given);

			return called.isErr() ? Result.err(called.error) : moveItem(kit, called.value);
		}),
		quickMove: traced("quickMove", async (...given: unknown[]) => {
			const called = quickMoveCall(given);

			return called.isErr() ? Result.err(called.error) : quickMove(kit, called.value.slot, called.value.options.guards);
		}),
		craft: traced("craft", async (...given: unknown[]) => {
			const called = craftCall(given);

			return called.isErr() ? Result.err(called.error) : craft(kit, called.value);
		}),
	});
};
