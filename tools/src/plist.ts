import { Array as Arr, Match, Predicate } from "effect";

export type PlistValue = string | number | boolean | ReadonlyArray<PlistValue> | { readonly [key: string]: PlistValue };

const escapeXml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const element = (value: PlistValue, depth: number): ReadonlyArray<string> => {
	const indent = "\t".repeat(depth);

	const array = (items: ReadonlyArray<PlistValue>) => (items.length === 0 ? [`${indent}<array/>`] : [`${indent}<array>`, ...items.flatMap((item) => element(item, depth + 1)), `${indent}</array>`]);

	const dict = (entries: ReadonlyArray<readonly [string, PlistValue]>) =>
		entries.length === 0
			? [`${indent}<dict/>`]
			: [`${indent}<dict>`, ...entries.flatMap(([key, item]) => [`${indent}\t<key>${escapeXml(key)}</key>`, ...element(item, depth + 1)]), `${indent}</dict>`];

	return Match.value(value).pipe(
		Match.when(Predicate.isString, (text) => [`${indent}<string>${escapeXml(text)}</string>`]),
		Match.when(Predicate.isBoolean, (flag) => [`${indent}<${flag}/>`]),
		Match.when(Predicate.isNumber, (number) => [`${indent}<integer>${number}</integer>`]),
		Match.when(Arr.isArray, array),
		Match.orElse((object) => dict(Object.entries(object).toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))),
	);
};

/** The value as an XML property list, as Python's `plistlib.dumps` writes it: keys sorted, tabs for indentation, integers only. */
export const plist = (value: PlistValue): string =>
	[
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		...element(value, 0),
		"</plist>",
		"",
	].join("\n");
