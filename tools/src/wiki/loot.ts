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

type Words = (part: LootPart) => string | null;

const ignored: Words = () => null;

/** The words for each loot condition the wiki explains, by condition name; null for a condition that says nothing the reader needs (an item surviving an explosion). */
const CONDITION_TEXT: ReadonlyMap<string, Words> = new Map<string, Words>([
	["survives_explosion", ignored],
	["entity_properties", ignored],
	["match_tool", toolText],
	["any_of", (part) => `with ${termsText(part.terms).map(withoutWith).join(" or ")}`],
	["all_of", (part) => termsText(part.terms).join(" and ")],
	["inverted", (part) => `without ${withoutWith(part.term === undefined ? "this" : (conditionText(part.term) ?? "this"))}`],
	["random_chance", (part) => `${percent(part.chance ?? 0)} chance`],
	["random_chance_with_enchanted_bonus", (part) => `${percent(part.unenchanted_chance ?? 0)} chance, higher with Looting`],
	["table_bonus", (part) => `${percent(part.chances?.[0] ?? 0)} chance, higher with Fortune`],
	["killed_by_player", () => "only when killed by a player"],
	[
		"block_state_property",
		(part) =>
			`when ${Object.entries(part.properties ?? {})
				.map(([key, value]) => `${key}=${value}`)
				.join(", ")}`,
	],
]);

/** The words for one loot condition, or null for one the reader needs no words for; an unknown condition reads as its bare name. */
const conditionText = (part: LootPart): string | null => {
	const text = CONDITION_TEXT.get(bare(part.condition ?? ""));

	return text === undefined ? bare(part.condition ?? "a condition") : text(part);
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

/** What else holds for a child of alternatives, given its own conditions and those of the children before it: `without Silk Touch` when those are all tools, else `otherwise` for a child with none of its own. */
const otherwiseText = (own: ReadonlyArray<string>, earlier: ReadonlyArray<string>): string[] => {
	if (earlier.length === 0) return [];

	if (earlier.every((text) => text.startsWith("with "))) return [`without ${[...new Set(earlier.map(withoutWith))].join(" or ")}`];

	return own.length === 0 ? ["otherwise"] : [];
};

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

				return dropsOf(child, [...when, ...otherwiseText(conditionsText(child.conditions), earlier)], tables);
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
