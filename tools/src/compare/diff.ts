import { Option, Predicate, Schema } from "effect";

export type Json = Schema.Json;

export interface Delta {
	readonly path: string;
	readonly old: Option.Option<Json>;
	readonly new: Option.Option<Json>;
}

export interface Difference extends Delta {
	readonly run: string;
}

type Leaf = readonly [path: string, value: Json];

const escape = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1").replaceAll("[", "~2");

const isItems = (value: Json): value is Schema.JsonArray => Array.isArray(value);

export const isFields = (value: Json): value is Schema.JsonObject => Predicate.isObject(value) && !Array.isArray(value);

const leaves = (value: Json, path: string): ReadonlyArray<Leaf> => {
	if (isItems(value)) {
		return value.length === 0 ? [[path, value]] : value.flatMap((item, index) => leaves(item, `${path}[${index}]`));
	}

	if (isFields(value)) {
		const entries = Object.entries(value);

		return entries.length === 0 ? [[path, value]] : entries.flatMap(([key, item]) => leaves(item, `${path}/${escape(key)}`));
	}

	return [[path, value]];
};

const masked = ([path, value]: Leaf): Leaf => (path.endsWith("/at") && Predicate.isString(value) ? [path, "<time>"] : [path, value]);

const sameJson = (left: Json, right: Json): boolean => JSON.stringify(left) === JSON.stringify(right);

/** Every place two JSON values differ, as leaf paths like `/body/moments[3]/at` (`~` in a key is written `~0`, `/` `~1`, `[` `~2`). Object key order and number spelling (`1` or `1.0`) do not count. `maskTimes` hides string values of `at` keys. */
export const diff = (old: Json, now: Json, prefix: string, maskTimes: boolean): ReadonlyArray<Delta> => {
	const read = (value: Json) => new Map((maskTimes ? leaves(value, prefix).map(masked) : leaves(value, prefix)));
	const before = read(old);
	const after = read(now);

	return [...new Set([...before.keys(), ...after.keys()])].toSorted().flatMap((path) => {
		const [was, is] = [before.get(path), after.get(path)];

		return was !== undefined && is !== undefined && sameJson(was, is) ? [] : [{ path, old: Option.fromUndefinedOr(was), new: Option.fromUndefinedOr(is) }];
	});
};

/** A value as one short line for the report, keys sorted. */
export const show = (value: Option.Option<Json>): string =>
	Option.match(value, {
		onNone: () => "(absent)",
		onSome: (json) => {
			const text = JSON.stringify(json, (_, item) => (isFields(item) ? Object.fromEntries(Object.entries(item).toSorted()) : item));

			return text.length > 160 ? `${text.slice(0, 160)}…` : text;
		},
	});
