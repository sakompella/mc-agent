import { Rcon } from "@lamo/tools/rcon";
import { Effect, Schema } from "effect";
import { PlayerOffline, type ReadFailure } from "./replies.ts";

/**
 * What a continued run gives the player back (`restoreCommands`): where they stood and looked, what they carried and their experience, as the server
 * printed them. Health and hunger are not kept: the set-up heals and feeds the player, and no command sets either.
 */
export const PlayerState = Schema.Struct({
	dimension: Schema.String,
	pos: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number]),
	rotation: Schema.Tuple([Schema.Number, Schema.Number]),
	level: Schema.Int,
	progress: Schema.Number,
	/** The `Inventory` and `equipment` tags as SNBT. */
	inventory: Schema.String,
	equipment: Schema.String,
});

export type PlayerState = typeof PlayerState.Type;

/** A parsed SNBT value: a compound keeps each value's source text beside its parse, so components go back into a command as written. */
type Snbt =
	| { readonly kind: "compound"; readonly entries: ReadonlyArray<{ readonly key: string; readonly raw: string; readonly value: Snbt }> }
	| { readonly kind: "list"; readonly items: ReadonlyArray<Snbt> }
	| { readonly kind: "scalar"; readonly text: string };

/** Parses the SNBT the server prints (`data get`), quoted strings and typed numbers kept as their text. */
export const parseSnbt = (source: string): Snbt => {
	let at = 0;

	const space = () => {
		while (/\s/.test(source[at] ?? "")) at++;
	};

	const expect = (char: string) => {
		space();

		if (source[at] !== char) throw new Error(`SNBT: expected ${char} at ${at} in ${source.slice(Math.max(0, at - 20), at + 20)}`);
		at++;
	};

	const scalar = (): string => {
		space();
		const start = at;
		const quote = source[at];

		if (quote === '"' || quote === "'") {
			at++;

			while (source[at] !== quote) at += source[at] === "\\" ? 2 : 1;
			at++;

			return source.slice(start, at);
		}

		while (at < source.length && !/[,:\]}\s]/.test(source[at] ?? "")) at++;

		return source.slice(start, at);
	};

	const value = (): Snbt => {
		space();

		if (source[at] === "{") {
			at++;
			const entries: Array<{ key: string; raw: string; value: Snbt }> = [];

			space();

			while (source[at] !== "}") {
				const key = scalar();

				expect(":");
				space();
				const start = at;
				const parsed = value();

				entries.push({ key: key.startsWith('"') ? JSON.parse(key) : key, raw: source.slice(start, at).trim(), value: parsed });
				space();

				if (source[at] === ",") at++;
				space();
			}

			at++;

			return { kind: "compound", entries };
		}

		if (source[at] === "[") {
			at++;
			space();

			if (/^[BIL];/.test(source.slice(at, at + 2))) at += 2;
			const items: Snbt[] = [];

			space();

			while (source[at] !== "]") {
				items.push(value());
				space();

				if (source[at] === ",") at++;
				space();
			}

			at++;

			return { kind: "list", items };
		}

		return { kind: "scalar", text: scalar() };
	};

	return value();
};

const field = (compound: Snbt, key: string): Snbt | undefined => (compound.kind === "compound" ? compound.entries.find((entry) => entry.key === key)?.value : undefined);

const text = (value: Snbt | undefined): string => (value?.kind === "scalar" ? value.text.replace(/^"(.*)"$/, "$1") : "");

/** The item argument and count of one stack, as `item replace` takes them: `id[component=value,...] count`. */
const stackArgument = (stack: Snbt): string => {
	const components = field(stack, "components");
	const listed = components?.kind === "compound" ? components.entries.map((entry) => (entry.key.startsWith("!") ? entry.key : `${entry.key}=${entry.raw}`)) : [];

	return `${text(field(stack, "id"))}${listed.length > 0 ? `[${listed.join(",")}]` : ""} ${text(field(stack, "count")) || "1"}`;
};

/** The slot `item replace` names for an `Inventory` slot number: 0 to 8 the hotbar, 9 to 35 the rest. */
const inventorySlot = (slot: number): string => (slot < 9 ? `hotbar.${slot}` : `inventory.${slot - 9}`);

const EQUIPMENT_SLOTS = new Map([
	["head", "armor.head"],
	["chest", "armor.chest"],
	["legs", "armor.legs"],
	["feet", "armor.feet"],
	["offhand", "weapon.offhand"],
]);

/** The commands that put `state` back on `player`, who must hold nothing: where they stood, each stack in its slot, their experience. */
export const restoreCommands = (player: string, state: PlayerState): string[] => {
	const [x, y, z] = state.pos;
	const [yaw, pitch] = state.rotation;
	const inventory = parseSnbt(state.inventory);
	const equipment = parseSnbt(state.equipment);

	const stacks =
		inventory.kind === "list" ? inventory.items.map((stack) => `item replace entity ${player} ${inventorySlot(Number.parseInt(text(field(stack, "Slot")), 10))} with ${stackArgument(stack)}`) : [];

	const worn =
		equipment.kind === "compound"
			? equipment.entries.flatMap((entry) => {
					const slot = EQUIPMENT_SLOTS.get(entry.key);

					return slot === undefined ? [] : [`item replace entity ${player} ${slot} with ${stackArgument(entry.value)}`];
				})
			: [];

	return [
		`execute in ${state.dimension} run tp ${player} ${x} ${y} ${z} ${yaw} ${pitch}`,
		...stacks,
		...worn,
		`xp set ${player} ${state.level} levels`,
		`xp set ${player} ${Math.floor(state.progress * xpToNext(state.level))} points`,
	];
};

/** Points from level `level` to the next, as the game counts them. */
const xpToNext = (level: number): number => (level >= 31 ? 9 * level - 158 : level >= 16 ? 5 * level - 38 : 2 * level + 7);

const DATA = / has the following entity data: (.*)$/s;

const data = (player: string, path: string) =>
	Effect.flatMap(
		Rcon.use((rcon) => rcon.command(`data get entity ${player} ${path}`)),
		(reply): Effect.Effect<string, PlayerOffline> => {
			const found = DATA.exec(reply);

			return found?.[1] === undefined ? Effect.fail(new PlayerOffline({ player, reply })) : Effect.succeed(found[1]);
		},
	);

/** A tag the player has none of reads as empty: an empty inventory or no equipment. */
const dataOr = (player: string, path: string, empty: string) => Effect.catchTag(data(player, path), "PlayerOffline", () => Effect.succeed(empty));

const numbers = (snbt: string): number[] => (snbt.match(/-?\d+(\.\d+)?(E-?\d+)?/gi) ?? []).map(Number);

/** The player's state as `restoreCommands` puts it back. */
export const readPlayerState = (player: string): Effect.Effect<PlayerState, ReadFailure, Rcon> =>
	Effect.gen(function* () {
		const [x = 0, y = 0, z = 0] = numbers(yield* data(player, "Pos"));
		const [yaw = 0, pitch = 0] = numbers(yield* data(player, "Rotation"));

		return {
			dimension: (yield* data(player, "Dimension")).replace(/^"(.*)"$/, "$1"),
			pos: [x, y, z] as const,
			rotation: [yaw, pitch] as const,
			level: numbers(yield* data(player, "XpLevel"))[0] ?? 0,
			progress: numbers(yield* data(player, "XpP"))[0] ?? 0,
			inventory: yield* dataOr(player, "Inventory", "[]"),
			equipment: yield* dataOr(player, "equipment", "{}"),
		};
	});
