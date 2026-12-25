import { Result } from "better-result";
import { craftCall, eatCall, equipCall, findSlotsCall, gatherCall, holdCall, mineCall, moveItemCall, msgCall, quickMoveCall, surfaceCall, walkCall } from "./calls.ts";
import { gatherStep } from "./gather.ts";
import { changesBetween, type Seen } from "./changes.ts";
import { coded, codedResult } from "./failures.ts";
import { craft, equip, findSlots, moveItem, quickMove } from "./menus.ts";
import { mineStep } from "./mining.ts";
import { surfaceStep } from "./surface.ts";
import { fairState } from "./state.ts";
import { attackDrive } from "./attack.ts";
import { ALL_READS, heldStep, seenOf, type Drive, type StepFacts, type StepKit, type Stepped } from "./steps.ts";
import type { After, Applied, ClickArgs, Core, Held, HelperRead, InteractInput, Log, Observation, ObserveArgs, Outcome, Settled } from "./public.ts";
import type {
	Bot,
	BotError,
	BotOutcome,
	BotResult,
	ClickAfter,
	Ending,
	GatherAfter,
	HeldAfter,
	Hurt,
	MineAfter,
	MoveKeys,
	StepAfter,
	StepEnd,
	StepOptions,
	StepResult,
	WalkKeys,
} from "./public-bot.ts";
import type { GameEvent } from "./public-events.ts";

const withoutPixels: (observation: Observation) => Seen = seenOf;

/** `eat`'s `maxMs` when the caller gives none. */
const EAT_MS = 3000;

/** How long a step that ended `damage` waits for the client to report the hit, which reaches the events up to a poll (about a quarter second) after the health showed it. */
const HURT_WAIT_MS = 800;

/** The hit a `hurt` event reports, without the event's own `kind`, `seq` and `time`. */
const hurtOf = ({ cause, amount, attacker }: Extract<GameEvent, { kind: "hurt" }>): Hurt => {
	const hurt: Hurt = { cause, amount };

	if (attacker !== undefined) hurt.attacker = attacker;

	return hurt;
};

/** The steps' `after`s, each cut to what its family of steps reports: the held steps' `moved`, `mine`'s `dropped`, and nothing more for the click steps. */
const heldReport = ({ frame, state, changed, moved, unguarded }: StepFacts, ending: Ending): StepAfter => {
	const after: StepAfter = { frame, state, changed, ...ending };

	if (moved !== undefined) after.moved = moved;

	if (unguarded === true) after.unguarded = true;

	return after;
};

const mineReport = (facts: StepFacts, ending: Ending): MineAfter => ({ ...heldReport(facts, ending), broke: ending.endedBy === "until", dropped: facts.dropped });

const gatherReport = (facts: StepFacts, ending: Ending): GatherAfter => ({
	...heldReport(facts, ending),
	got: facts.gathered?.got ?? 0,
	gained: facts.gathered?.gained ?? [],
	tried: facts.gathered?.tried ?? 0,
	skipped: facts.gathered?.skipped ?? [],
	leaves: facts.gathered?.leaves ?? 0,
});

const clickReport = ({ frame, state, changed }: StepFacts, ending: Ending): ClickAfter => ({ frame, state, changed, ...ending });

/** A `Busy` error's `reason` as a trace field. */
const reasonOf = (error: BotError): { reason?: string } => (error.kind === "Busy" && error.reason !== undefined ? { reason: error.reason } : {});

const NOT_HELD: Promise<Outcome<Settled>> = Promise.resolve(Result.ok({}));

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

	/** The newest frame with the helper reads `wanted` of those the run has on, which the first `ReadOff`s narrow to, and without the frame's image unless `image`. */
	const look = async (wanted: readonly HelperRead[], image: boolean): Promise<Outcome<Observation>> => {
		for (;;) {
			const args: ObserveArgs = { reads: wanted.filter((read) => reads.includes(read)) };

			if (!image) args.pixels = false;
			const observed = await core.observe(args);

			if (observed.isOk() || observed.error.kind !== "ReadOff") return observed;
			const off = observed.error.read;

			reads = reads.filter((read) => read !== off);
		}
	};

	/** The newest frame with every helper read the run has on. */
	const observe = (): Promise<Outcome<Observation>> => look(ALL_READS, true);

	const afterOf = async (before: Seen, settled: Promise<Outcome<Settled>>): Promise<BotOutcome<HeldAfter>> => {
		const measured = await settled;

		if (measured.isErr()) return Result.err(coded(measured.error));

		return codedResult(await observe()).map((now) => {
			const after: HeldAfter = { frame: now.frame, state: fairState(now), changed: changesBetween(before, withoutPixels(now)) };

			if (measured.value.moved !== undefined) after.moved = measured.value.moved;

			return after;
		});
	};

	const act = async <T extends Applied | Held>(send: () => Promise<Outcome<T>>): Promise<BotOutcome<BotResult<T, HeldAfter>>> => {
		const before = await observe();

		if (before.isErr()) return Result.err(coded(before.error));

		return codedResult(await send()).map((acted) => ({ ...acted, after: afterOf(withoutPixels(before.value), "settled" in acted ? acted.settled : NOT_HELD) }));
	};

	/** The events' cursor before a step, which its hits are looked for after; null when the events could not say. */
	const eventsHead = async (): Promise<number | null> => (await core.events.read({ cursor: null })).map((head) => head.cursor).unwrapOr(null);

	/** The hits the events show after `cursor`, waiting up to `HURT_WAIT_MS` for the first. */
	const hurtSince = async (cursor: number | null): Promise<Hurt[]> => {
		const hurt: Hurt[] = [];
		const until = performance.now() + HURT_WAIT_MS;
		let at = cursor;

		while (at !== null && hurt.length === 0 && performance.now() < until) {
			const batch = await core.events.read({ cursor: at, waitMs: Math.max(1, Math.min(250, Math.ceil(until - performance.now()))) });

			if (batch.isErr()) break;
			at = batch.value.cursor;

			for (const event of batch.value.events) if (event.kind === "hurt") hurt.push(hurtOf(event));
		}

		return hurt;
	};

	/** How a step that ended `endedBy` is reported: with the hits that ended it, for `damage`. */
	const endingOf = async (endedBy: StepEnd, cursor: number | null): Promise<Ending> => (endedBy === "damage" ? { endedBy, hurt: await hurtSince(cursor) } : { endedBy });

	const kit: StepKit = { core, observe, poll: (wanted) => look(wanted, false), has: (read) => reads.includes(read) };

	const mine = async (...given: unknown[]): Promise<Stepped> => {
		const called = mineCall(given);

		return called.isErr() ? Result.err(called.error) : mineStep(kit, called.value);
	};

	/** Equips `name` unless it is selected, then holds use until hunger rises or the selected stack of `name` shrinks. */
	const eat = async (...given: unknown[]): Promise<Stepped> => {
		const called = eatCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { name, options } = called.value;
		const { maxMs = EAT_MS, guards, signal } = options;
		const observed = await observe();

		if (observed.isErr()) return Result.err(observed.error);
		const hotbar = observed.value.hotbar;

		if (hotbar?.slots[hotbar.selected]?.name !== name) {
			const equipped = await equip(kit, name, { guards, signal });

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
				signal,
				needs: [],
				until: ({ changed }) =>
					(changed.hunger !== undefined && changed.hunger.to > changed.hunger.from) || changed.hotbar.some((count) => count.slot === slot && count.item === name && count.to < count.from),
			},
		);
	};

	/** Observes, then holds the drive `driveFrom` gives for that frame. */
	const held = async (driveFrom: (before: Observation) => Drive, options: StepOptions): Promise<Stepped> => {
		const before = await observe();

		return before.isErr() ? Result.err(before.error) : heldStep(kit, before.value, driveFrom(before.value), options);
	};

	/** `walk`, which takes the move keys and the step's options as one object. */
	const walk = async (...given: unknown[]): Promise<Stepped> => {
		const called = walkCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { until, maxMs, guards, signal, ...rest } = called.value;
		const keys = keysOf(rest);

		return held(() => ({ keys, walks: keys.forward !== 0 || keys.strafe !== 0 }), { until, maxMs, guards, signal });
	};

	/** `hold`: a button or move keys, then the step's options. */
	const hold = async (...given: unknown[]): Promise<Stepped> => {
		const called = holdCall(given);

		if (called.isErr()) return Result.err(called.error);
		const { action, options } = called.value;

		if (action === "attack") return held(attackDrive, options);

		return held(() => (action === "use" ? { button: action } : { keys: keysOf(action), walks: false }), options);
	};

	/**
	 * Runs `step` and reports it as its family's `report` says, with its errors coded. It writes the trace line of one step call: `bot.NAME` with `endedBy`, or the refusal's or plumbing error's `kind` as `refused`, or `failed` for an error after
	 * the first input, with a `Busy`'s `reason`. A refusal is written before the call resolves, an ended step once its `after` did, so awaiting `after` leaves its line in the trace. A line the log refuses is dropped.
	 */
	const stepper =
		<P extends unknown[], A extends After>(name: string, report: (facts: StepFacts, ending: Ending) => A, step: (...args: P) => Promise<Stepped>) =>
		async (...args: P): Promise<BotOutcome<StepResult<A>>> => {
			const cursor = await eventsHead();
			const stepped = await step(...args);

			if (stepped.isErr()) {
				const error = coded(stepped.error);

				await log.info(`bot.${name}`, { refused: error.kind, ...reasonOf(error) });

				return Result.err(error);
			}

			const after = stepped.value.after.then(async (ended): Promise<BotOutcome<A>> => {
				if (ended.isErr()) {
					const error = coded(ended.error);

					await log.info(`bot.${name}`, { failed: error.kind, ...reasonOf(error) });

					return Result.err(error);
				}

				const ending = await endingOf(ended.value.endedBy, cursor);

				await log.info(`bot.${name}`, { endedBy: ending.endedBy });

				return Result.ok(report(ended.value, ending));
			});

			return Result.ok({ ...stepped.value, after });
		};

	return Object.freeze({
		observe: async () => codedResult(await observe()).map((now) => ({ frame: now.frame, state: fairState(now) })),
		move: (args) => act(() => core.move(args)),
		look: (args) => act(() => core.look(args)),
		aim: (args) => act(() => core.aim(args)),
		// SAFETY: `core.interact` answers a held button with `Held` and a click or a key with `Applied`, the type `interact` gives each input.
		interact: (input: InteractInput) => act(() => core.interact(input)) as never,
		gui: Object.freeze({ click: (args: ClickArgs) => act(() => core.gui.click(args)) }),
		hold: stepper("hold", heldReport, hold),
		mine: stepper("mine", mineReport, mine),
		walk: stepper("walk", heldReport, walk),
		surface: stepper("surface", heldReport, async (...given: unknown[]) => {
			const called = surfaceCall(given);

			return called.isErr() ? Result.err(called.error) : surfaceStep(kit, called.value);
		}),
		equip: stepper("equip", clickReport, async (...given: unknown[]) => {
			const called = equipCall(given);

			return called.isErr() ? Result.err(called.error) : equip(kit, called.value.name, called.value.options);
		}),
		eat: stepper("eat", heldReport, eat),
		gather: stepper("gather", gatherReport, async (...given: unknown[]) => {
			const called = gatherCall(given);

			return called.isErr() ? Result.err(called.error) : gatherStep(kit, called.value.id, called.value.options);
		}),
		findSlots: async (...given: unknown[]) => {
			const called = findSlotsCall(given);

			if (called.isErr()) return Result.err(coded(called.error));
			const found = codedResult(await findSlots(kit, called.value));

			await log.info("bot.findSlots", found.isOk() ? { found: found.value.length } : { refused: found.error.kind });

			return found;
		},
		msg: async (...given: unknown[]) => {
			const called = msgCall(given);

			return called.isErr() ? Result.err(coded(called.error)) : codedResult(await core.say(`/msg ${called.value.name} ${called.value.text}`));
		},
		moveItem: stepper("moveItem", clickReport, async (...given: unknown[]) => {
			const called = moveItemCall(given);

			return called.isErr() ? Result.err(called.error) : moveItem(kit, called.value);
		}),
		quickMove: stepper("quickMove", clickReport, async (...given: unknown[]) => {
			const called = quickMoveCall(given);

			return called.isErr() ? Result.err(called.error) : quickMove(kit, called.value.slot, called.value.options);
		}),
		craft: stepper("craft", clickReport, async (...given: unknown[]) => {
			const called = craftCall(given);

			return called.isErr() ? Result.err(called.error) : craft(kit, called.value);
		}),
	});
};
