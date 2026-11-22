import { Predicate } from "effect";
import { bare, type LootEntry, type LootPart, type LootTable, type NumberProvider } from "./game-data.ts";

/** One thing a loot table can give: the item, how many, and what has to hold for it. */
export interface Drop {
	readonly item: string;
	readonly amount: string;
	readonly when: ReadonlyArray<string>;
	readonly notes: ReadonlyArray<string>;
}

const amountOf = (count: number | NumberProvider): string => {
	if (Predicate.isNumber(count)) return String(count);

	if (count.type === "minecraft:uniform") return `${count.min ?? 0}-${count.max ?? 0}`;

	if (count.type === "minecraft:binomial") return `0-${count.n ?? 0} (chance ${count.p ?? 0} each)`;

	return String(count.value ?? 1);
};

const percent = (chance: number): string => `${Number((chance * 100).toPrecision(3))}%`;

const withoutWith = (text: string): string => text.replace(/^with /, "");

const titleCase = (id: string): string =>
	bare(id)
		.replaceAll("_", " ")
		.replace(/\b\w/g, (letter) => letter.toUpperCase());

const toolText = (part: LootPart): string => {
	const enchantment = part.predicate?.predicates?.["minecraft:enchantments"]?.[0]?.enchantments;
	const items = part.predicate?.items;

	if (enchantment !== undefined) return `with ${titleCase(enchantment)}`;

	if (items !== undefined) return `with ${items.startsWith("#") ? `any ${bare(items.slice(1))}` : bare(items)}`;

	return "with a certain tool";
};

const termsText = (terms: ReadonlyArray<LootPart> | undefined): string[] => (terms ?? []).flatMap((term) => conditionText(term) ?? []);

/** The words for one loot condition, or null for a condition that says nothing the reader needs (an item surviving an explosion). */
const conditionText = (part: LootPart): string | null => {
	switch (bare(part.condition ?? "")) {
		case "survives_explosion":
		case "entity_properties":
			return null;
		case "match_tool":
			return toolText(part);
		case "any_of":
			return `with ${termsText(part.terms).map(withoutWith).join(" or ")}`;
		case "all_of":
			return termsText(part.terms).join(" and ");
		case "inverted":
			return `without ${withoutWith(part.term === undefined ? "this" : (conditionText(part.term) ?? "this"))}`;
		case "random_chance":
			return `${percent(part.chance ?? 0)} chance`;
		case "random_chance_with_enchanted_bonus":
			return `${percent(part.unenchanted_chance ?? 0)} chance, higher with Looting`;
		case "table_bonus":
			return `${percent(part.chances?.[0] ?? 0)} chance, higher with Fortune`;
		case "killed_by_player":
			return "only when killed by a player";
		case "block_state_property":
			return `when ${Object.entries(part.properties ?? {})
				.map(([key, value]) => `${key}=${value}`)
				.join(", ")}`;
		default:
			return bare(part.condition ?? "a condition");
	}
};

const conditionsText = (parts: ReadonlyArray<LootPart> | undefined): string[] => (parts ?? []).flatMap((part) => conditionText(part) ?? []);

const FUNCTION_NOTES: ReadonlyMap<string, string> = new Map([
	["apply_bonus", "more with Fortune"],
	["enchanted_count_increase", "more with Looting"],
	["furnace_smelt", "comes cooked if the mob dies on fire"],
]);

interface Quantity {
	readonly amount: string;
	readonly notes: ReadonlyArray<string>;
}

const quantityOf = (parts: ReadonlyArray<LootPart> | undefined): Quantity => {
	const functions = parts ?? [];
	const count = functions.find((part) => bare(part.function ?? "") === "set_count")?.count;

	return { amount: count === undefined ? "1" : amountOf(count), notes: functions.flatMap((part) => FUNCTION_NOTES.get(bare(part.function ?? "")) ?? []) };
};

/** What holds for a child of alternatives that has no condition of its own, when the children before it had these: `without Silk Touch` when they are all tools, else `otherwise`. */
const otherwiseText = (earlier: ReadonlyArray<string>): string => (earlier.every((text) => text.startsWith("with ")) ? `without ${[...new Set(earlier.map(withoutWith))].join(" or ")}` : "otherwise");

const dropsOf = (entry: LootEntry, inherited: ReadonlyArray<string>, tables: ReadonlyMap<string, LootTable>): Drop[] => {
	const when = [...inherited, ...conditionsText(entry.conditions)];

	switch (bare(entry.type)) {
		case "item":
			return [{ item: bare(entry.name ?? ""), ...quantityOf(entry.functions), when }];
		case "tag":
			return [{ item: `#${bare(entry.name ?? "")}`, ...quantityOf(entry.functions), when }];
		case "loot_table": {
			const nested = tables.get(bare(entry.value ?? ""));

			return nested === undefined ? [] : tableDrops(nested, tables).map((drop) => ({ ...drop, when: [...when, ...drop.when] }));
		}

		case "alternatives":
			return (entry.children ?? []).flatMap((child, index, children) => {
				const earlier = children.slice(0, index).flatMap((sibling) => conditionsText(sibling.conditions));

				return dropsOf(child, conditionsText(child.conditions).length === 0 && earlier.length > 0 ? [...when, otherwiseText(earlier)] : when, tables);
			});
		case "group":
		case "sequence":
			return (entry.children ?? []).flatMap((child) => dropsOf(child, when, tables));
		default:
			return [];
	}
};

/** Every item a loot table can give, with its amount and conditions. Equal drops are listed once. */
export const tableDrops = (table: LootTable, tables: ReadonlyMap<string, LootTable>): Drop[] => {
	const all = (table.pools ?? []).flatMap((pool) => pool.entries.flatMap((entry) => dropsOf(entry, conditionsText(pool.conditions), tables)));
	const seen = new Set<string>();

	return all.filter((drop) => {
		const key = JSON.stringify(drop);

		if (seen.has(key)) return false;

		seen.add(key);

		return true;
	});
};

/** A drop as one line of text: `raw_iron 1 (more with Fortune)` or `iron_ore 1, with Silk Touch`. */
export const dropLine = (drop: Drop): string => `${drop.item} ${dropDetail(drop)}`;

/** What a drop says besides its item: `1, with Silk Touch (more with Fortune)`. */
export const dropDetail = (drop: Drop): string => {
	const conditions = drop.when.length === 0 ? "" : `, ${drop.when.join(", ")}`;
	const notes = drop.notes.length === 0 ? "" : ` (${drop.notes.join("; ")})`;

	return `${drop.amount}${conditions}${notes}`;
};
