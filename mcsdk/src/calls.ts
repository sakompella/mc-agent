import { Result } from "better-result";
import { badArgument } from "./steps.ts";
import type { Button, PlumbingError } from "./public.ts";
import type { CraftGrid, GatherOptions, MineOptions, SlotPlace, StepControl, StepOptions, SurfaceOptions, WalkKeys } from "./public-bot.ts";

type BadArgument = Extract<PlumbingError, { kind: "BadArgument" }>;

/**
 * Agent code is not typed when it runs: a bot step can be called with positional arguments where it takes an object, without its `maxMs`, or with a field it does not have.
 * Each step has a signature: how its call is written (`usage`, which an error shows) and the `fields` of its options object, `required` or not. `wrongCall` answers a call of any
 * step that does not fit, as a `BadArgument` that names the field and the call as it should be written.
 */
type CallSignature = { usage: string; fields: readonly string[]; required: readonly string[] };

const WALK: CallSignature = {
	usage:
		"bot.walk({ forward?: -1 | 0 | 1, strafe?: -1 | 0 | 1, gait?: 'walk' | 'sprint' | 'sneak', jump?: boolean, until?, maxMs: number, guards?, signal? }), for example bot.walk({ forward: 1, maxMs: 2000 })",
	fields: ["forward", "strafe", "gait", "jump", "until", "maxMs", "guards", "signal"],
	required: ["maxMs"],
};

const HOLD: CallSignature = {
	usage: "bot.hold(action, { until?, maxMs: number, guards?, signal? }) with action 'attack', 'use' or move keys { forward?, strafe?, gait?, jump? }, for example bot.hold('attack', { maxMs: 3000 })",
	fields: ["until", "maxMs", "guards", "signal"],
	required: ["maxMs"],
};

const MINE: CallSignature = {
	usage: "bot.mine({ maxMs?: number, pickupMs?: number, guards?, signal? }), for example bot.mine({ maxMs: 5000 }) or bot.mine()",
	fields: ["maxMs", "pickupMs", "guards", "signal"],
	required: [],
};

const SURFACE: CallSignature = {
	usage: "bot.surface({ maxMs?: number, guards?, signal? }), for example bot.surface({ maxMs: 8000 }) or bot.surface()",
	fields: ["maxMs", "guards", "signal"],
	required: [],
};

const EAT: CallSignature = { usage: "bot.eat(name, { maxMs?: number, guards?, signal? }), for example bot.eat('bread')", fields: ["maxMs", "guards", "signal"], required: [] };

const EQUIP: CallSignature = { usage: "bot.equip(name, { guards?, signal? }), for example bot.equip('stone_pickaxe')", fields: ["guards", "signal"], required: [] };

const QUICK_MOVE: CallSignature = {
	usage: "bot.quickMove({ group, index }, { guards?, signal? }), for example bot.quickMove({ group: 'inventory', index: 0 })",
	fields: ["guards", "signal"],
	required: [],
};

const GATHER: CallSignature = {
	usage: "bot.gather(id, { count?: number, maxMs?: number, guards?, until?, signal? }), for example bot.gather('oak_log', { count: 4 })",
	fields: ["count", "maxMs", "guards", "until", "signal"],
	required: [],
};

const SLOT: CallSignature = { ...QUICK_MOVE, fields: ["group", "index"], required: ["group", "index"] };

const KEYS: CallSignature = { ...HOLD, fields: ["forward", "strafe", "gait", "jump"], required: [] };

const MOVE_ITEM: CallSignature = {
	usage:
		"bot.moveItem({ from: { group, index }, to: { group, index }, count?: number, guards?, signal? }), for example bot.moveItem({ from: { group: 'inventory', index: 0 }, to: { group: 'hotbar', index: 1 } })",
	fields: ["from", "to", "count", "guards", "signal"],
	required: ["from", "to"],
};

const CRAFT: CallSignature = {
	usage: "bot.craft({ grid: (string | null)[][], count?: number, guards?, signal? }), for example bot.craft({ grid: [['oak_log']] })",
	fields: ["grid", "count", "guards", "signal"],
	required: ["grid"],
};

const MSG: CallSignature = { usage: "bot.msg(name, text), for example bot.msg('Alex', 'meet me at the tree')", fields: [], required: [] };

const FIND_SLOTS: CallSignature = { usage: "bot.findSlots(name), for example bot.findSlots('oak_log')", fields: [], required: [] };

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- agent code is untyped at run time; this is where its arguments are told apart
const describe = (value: unknown): string => {
	if (value === null) return "null";

	if (Array.isArray(value)) return "an array";

	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- see above
	return typeof value === "object" ? "an object" : `${typeof value} ${JSON.stringify(value) ?? "undefined"}`; // oxlint-disable-line anti-slop/no-runtime-typeof -- see above
};

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- agent code is untyped at run time; this is where its arguments are told apart
const isRecord = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

// oxlint-disable-next-line anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- agent code is untyped at run time; this is where its arguments are told apart
const isText = (value: unknown): value is string => typeof value === "string";

const wrongCall = (signature: CallSignature, field: string, problem: string): BadArgument => badArgument(field, `${problem}. Call it as ${signature.usage}.`);

/** The error for `value` as the options object of `signature`, or null when it is one: an object (absent where no field is required) with no field outside `signature.fields` and every required one. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- agent code is untyped at run time; this is where its arguments are told apart
const optionsProblem = (signature: CallSignature, value: unknown, at = "options"): BadArgument | null => {
	if (value === undefined && signature.required.length === 0) return null;

	if (!isRecord(value)) return wrongCall(signature, at, `${at} must be an object, not ${describe(value)}`);
	const unknown = Object.keys(value).filter((key) => !signature.fields.includes(key));

	if (unknown.length > 0) return wrongCall(signature, unknown[0] ?? at, `unknown field${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => `'${key}'`).join(", ")}`);
	const given = new Map(Object.entries(value).filter(([, field]) => field !== undefined));
	const signal = given.get("signal");

	if (signal !== undefined && !(signal instanceof AbortSignal))
		return wrongCall(signature, "signal", `signal must be an AbortSignal, such as AbortSignal.timeout(5000) or mcsdk.core.events.signal(['chat']), not ${describe(signal)}`);
	const missing = signature.required.filter((key) => !given.has(key));

	return missing.length === 0 ? null : wrongCall(signature, missing[0] ?? at, `${missing.map((key) => `'${key}'`).join(", ")} ${missing.length === 1 ? "is" : "are"} required`);
};

/** The error for a call that gives `given` arguments where `signature` takes `count`, the last of them optional when `optionalLast`, or null. */
const countProblem = (signature: CallSignature, given: readonly unknown[], count: number, optionalLast: boolean): BadArgument | null =>
	given.length > count || given.length < (optionalLast ? count - 1 : count)
		? wrongCall(signature, "arguments", `it takes ${count === 1 ? "one argument" : `${count} arguments`}, not ${given.length}`)
		: null;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- agent code is untyped at run time; this is where its arguments are told apart
const nameProblem = (signature: CallSignature, name: unknown): BadArgument => wrongCall(signature, "name", `name must be a string, not ${describe(name)}`);

/** `Err` of the first of `problems` that is one, else `Ok` of nothing. */
const refusing = (...problems: (BadArgument | null)[]): Result<null, BadArgument> => {
	const first = problems.find((problem) => problem !== null);

	return first === undefined || first === null ? Result.ok(null) : Result.err(first);
};

type Given = readonly unknown[];

/** `walk`'s one argument: the move keys and the step's options. */
export const walkCall = (given: Given): Result<WalkKeys & StepOptions, BadArgument> =>
	refusing(countProblem(WALK, given, 1, false), optionsProblem(WALK, given[0], "args")).map(
		// SAFETY: `optionsProblem` found an object with `maxMs` and no field `walk` does not take; the types of the fields are for `heldStep` and `core.move` to check.
		() => given[0] as WalkKeys & StepOptions,
	);

/** `hold`'s two arguments: a button or move keys, and the step's options. */
export const holdCall = (given: Given): Result<{ action: Button | WalkKeys; options: StepOptions }, BadArgument> => {
	const [action, options] = given;
	const refused = refusing(countProblem(HOLD, given, 2, false), optionsProblem(HOLD, options), action === "attack" || action === "use" ? null : optionsProblem(KEYS, action, "action"));

	// SAFETY: `refusing` found `options` an object with `maxMs`, and `action` a button or an object of move keys.
	return refused.map(() => ({ action: action as Button | WalkKeys, options: options as StepOptions }));
};

/** `mine`'s optional argument. */
export const mineCall = (given: Given): Result<MineOptions, BadArgument> =>
	refusing(countProblem(MINE, given, 1, true), optionsProblem(MINE, given[0])).andThen(() => {
		// SAFETY: `optionsProblem` found an object, or none, with no field `mine` does not take.
		const options: MineOptions = given[0] === undefined ? {} : (given[0] as MineOptions);

		return options.pickupMs === undefined || (Number.isSafeInteger(options.pickupMs) && options.pickupMs >= 0)
			? Result.ok(options)
			: Result.err(wrongCall(MINE, "pickupMs", "pickupMs is a whole number of milliseconds, 0 to not wait for the pickup"));
	});

/** `surface`'s optional argument. */
export const surfaceCall = (given: Given): Result<SurfaceOptions, BadArgument> =>
	refusing(countProblem(SURFACE, given, 1, true), optionsProblem(SURFACE, given[0])).map(() => {
		// SAFETY: `optionsProblem` found an object, or none, with no field `surface` does not take.
		const options: SurfaceOptions = given[0] === undefined ? {} : (given[0] as SurfaceOptions);

		return options;
	});

/** `eat`'s and `equip`'s arguments: an item's name, and options. */
const namedCall = (signature: CallSignature, given: Given): Result<{ name: string; options: StepControl & { maxMs?: number } }, BadArgument> => {
	const [name, options] = given;

	// oxlint-disable-next-line anti-slop/no-known-value-widening -- agent code is untyped at run time, so `name` is unknown until `isText` says it is a string
	if (!isText(name)) return Result.err(nameProblem(signature, name));
	// SAFETY: `optionsProblem` found `options` an object with no field the step does not take, or none.
	const taken = refusing(countProblem(signature, given, 2, true), optionsProblem(signature, options)).map(() => (options ?? {}) as StepControl & { maxMs?: number });

	return taken.map((fields) => ({ name, options: fields }));
};

export const eatCall = (given: Given) => namedCall(EAT, given);

export const equipCall = (given: Given) => namedCall(EQUIP, given);

/** The longest chat message the game takes, and so the longest `/msg NAME TEXT`. */
const CHAT_MAX = 256;

/** A player's name: 1 to 16 letters, digits or underscores. */
const PLAYER_NAME = /^[A-Za-z0-9_]{1,16}$/;

/** `msg`'s two arguments: a player's name, and the text to whisper to them, which `msg` sends as the command `/msg NAME TEXT`. */
export const msgCall = (given: Given): Result<{ name: string; text: string }, BadArgument> => {
	const [name, text] = given;

	// oxlint-disable-next-line anti-slop/no-known-value-widening -- agent code is untyped at run time, so `name` is unknown until `isText` says it is a string
	if (!isText(name)) return Result.err(nameProblem(MSG, name));

	// oxlint-disable-next-line anti-slop/no-known-value-widening -- agent code is untyped at run time, so `text` is unknown until `isText` says it is a string
	if (!isText(text)) return Result.err(wrongCall(MSG, "text", `text must be a string, not ${describe(text)}`));

	if (!PLAYER_NAME.test(name)) return Result.err(wrongCall(MSG, "name", "name is a player's name: 1 to 16 letters, digits or underscores"));

	if (text.trim() === "") return Result.err(wrongCall(MSG, "text", "text is blank"));
	const room = CHAT_MAX - `/msg ${name} `.length;

	if (text.length > room) return Result.err(wrongCall(MSG, "text", `text is ${text.length} characters, and a whisper to ${name} takes at most ${room}`));

	return refusing(countProblem(MSG, given, 2, false)).map(() => ({ name, text }));
};

/** `findSlots`'s argument: an item's name. */
export const findSlotsCall = (given: Given): Result<string, BadArgument> => {
	const [name] = given;

	// oxlint-disable-next-line anti-slop/no-known-value-widening -- agent code is untyped at run time, so `name` is unknown until `isText` says it is a string
	if (!isText(name)) return Result.err(nameProblem(FIND_SLOTS, name));

	return refusing(countProblem(FIND_SLOTS, given, 1, false)).map(() => name);
};

/** `quickMove`'s arguments: a slot, and options. */
export const quickMoveCall = (given: Given): Result<{ slot: SlotPlace; options: StepControl }, BadArgument> => {
	const [slot, options] = given;
	const refused = refusing(countProblem(QUICK_MOVE, given, 2, true), optionsProblem(SLOT, slot, "slot"), optionsProblem(QUICK_MOVE, options));

	// SAFETY: `optionsProblem` found `slot` an object with a group and an index, and `options` an object or none that has only `guards`.
	return refused.map(() => ({ slot: slot as SlotPlace, options: (options ?? {}) as StepControl }));
};

/** `moveItem`'s one argument. */
export const moveItemCall = (given: Given): Result<{ from: SlotPlace; to: SlotPlace; count?: number } & StepControl, BadArgument> =>
	// SAFETY: `optionsProblem` found an object with `from` and `to` and no field `moveItem` does not take; `moveItem` checks the places and the count.
	refusing(countProblem(MOVE_ITEM, given, 1, false), optionsProblem(MOVE_ITEM, given[0], "args")).map(() => given[0] as { from: SlotPlace; to: SlotPlace; count?: number } & StepControl);

/** `craft`'s one argument. */
export const craftCall = (given: Given): Result<{ grid: CraftGrid; count?: number } & StepControl, BadArgument> =>
	// SAFETY: `optionsProblem` found an object with `grid` and no field `craft` does not take; `craft` checks the grid and the count.
	refusing(countProblem(CRAFT, given, 1, false), optionsProblem(CRAFT, given[0], "args")).map(() => given[0] as { grid: CraftGrid; count?: number } & StepControl);

/** A block's game id: lowercase letters, digits and underscores, as `crosshair` and `visibleSurfaces` name it. */
const GAME_ID = /^[a-z][a-z0-9_]{0,47}$/;

/** `gather`'s arguments: a block's game id, and options. */
export const gatherCall = (given: Given): Result<{ id: string; options: GatherOptions }, BadArgument> => {
	const [id, options] = given;

	// oxlint-disable-next-line anti-slop/no-known-value-widening -- agent code is untyped at run time, so `id` is unknown until `isText` says it is a string
	if (!isText(id)) return Result.err(wrongCall(GATHER, "id", `id must be a string, not ${describe(id)}`));

	if (!GAME_ID.test(id)) return Result.err(wrongCall(GATHER, "id", "id is a block's game id such as oak_log: lowercase letters, digits and underscores"));
	const refused = refusing(countProblem(GATHER, given, 2, true), optionsProblem(GATHER, options));

	if (refused.isErr()) return Result.err(refused.error);
	// SAFETY: `optionsProblem` found `options` an object with no field `gather` does not take, or none.
	const taken = (options ?? {}) as GatherOptions;

	if (taken.count !== undefined && (!Number.isSafeInteger(taken.count) || taken.count < 1)) return Result.err(wrongCall(GATHER, "count", "count is a positive whole number"));

	if (taken.maxMs !== undefined && (!Number.isSafeInteger(taken.maxMs) || taken.maxMs < 1)) return Result.err(wrongCall(GATHER, "maxMs", "maxMs is a positive safe integer"));

	return Result.ok({ id, options: taken });
};
