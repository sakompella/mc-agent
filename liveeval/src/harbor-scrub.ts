import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { Effect, FileSystem } from "effect";
import { parseSettings, withEnvironment, type Environment } from "@lamo/tools/site";
import { byCodePoint } from "@lamo/core/python-text";

/** What the Harbor export replaces in everything it writes: host paths, addresses, host names and this user's name. Its patterns are Python's, as the Harbor check reads them. */

/** Python's `\w`, `\d`, `\s` and `\b`, which match Unicode letters, digits and spaces. */
const WORD = String.raw`[\p{L}\p{N}_]`;

export const DIGIT = String.raw`\p{Nd}`;

const SPACE = String.raw`\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;

const EDGE = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;

export const whole = (pattern: string): RegExp => new RegExp(`^(?:${pattern})$`, "u");

export const NAME = whole(String.raw`[A-Za-z_][A-Za-z0-9_.]*`);

export const MODEL = whole(String.raw`[${WORD.slice(1, -1)}.-]+/[${WORD.slice(1, -1)}.:@-]+`);

const HOSTNAME = whole("[A-Za-z][A-Za-z0-9-]{1,62}");

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, String.raw`\$&`);

const HEX = "[0-9A-Fa-f]{1,4}";

/** What `scrub` replaces in everything the export writes, in order. */
const PRIVATE: ReadonlyArray<readonly [RegExp, (match: string) => string]> = [
	[
		new RegExp(String.raw`(?<![${WORD.slice(1, -1)}.~-])/(?:home|Users|root|nix|tmp|mnt|srv|opt|var|run|etc|data|media)/[^${SPACE}"'<>]*`, "gu"),
		(match) => match.replace(/\/+$/, "").split("/").at(-1) ?? "",
	],
	[new RegExp(String.raw`${EDGE}(?!127\.)${DIGIT}{1,3}(?:\.${DIGIT}{1,3}){3}${EDGE}`, "gu"), () => "<address>"],
	[new RegExp(String.raw`(?<![${WORD.slice(1, -1)}:])(?:(?:${HEX}:){7}${HEX}|(?:${HEX}(?::${HEX})*)?::(?:${HEX}(?::${HEX})*)?)(?![${WORD.slice(1, -1)}:])`, "gu"), () => "<address>"],
	[new RegExp(String.raw`${EDGE}[${WORD.slice(1, -1)}-]+\.(?:local|lan|ts\.net)${EDGE}`, "gu"), () => "<host>"],
	[new RegExp(`${EDGE}${escapeRegExp(basename(homedir()))}${EDGE}`, "gu"), () => "<user>"],
];

/** This machine's name and the hosts every set's settings name (server, client node, SSH targets), longest first. */
export const knownHosts = (checkout: string, environment: Environment) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const siteEnv = join(checkout, "run", "site.env");
		const setsDir = join(checkout, "run", "sets");

		const sets = (yield* fs.readDirectory(setsDir).pipe(Effect.orElseSucceed(() => [])))
			.filter((entry) => entry.endsWith(".env"))
			.toSorted(byCodePoint)
			.map((entry) => join(setsDir, entry));

		const files = [...((yield* fs.exists(siteEnv)) ? [siteEnv] : []), ...sets];

		const settings = yield* Effect.forEach(files, (file) =>
			fs.readFileString(file).pipe(
				Effect.flatMap((text) => parseSettings(basename(file), file, text)),
				Effect.map((parsed) => withEnvironment(parsed, environment)),
			),
		);

		const values = [hostname(), hostname(), ...settings.flatMap((each) => [...each].flatMap(([key, value]) => (/_(?:HOST|NODE|SSH)$/.test(key) ? [value] : [])))];

		const words = new Set(
			values.flatMap((value) => value.split(new RegExp(`[${SPACE}@]+`, "u")).flatMap((word) => [word, word.split(".")[0] ?? ""])).filter((part) => HOSTNAME.test(part) && part !== "ssh"),
		);

		return [...words].toSorted((left, right) => right.length - left.length || byCodePoint(left, right));
	});

/** The second layer: each absolute host path cut to its last part, and each address other than loopback, host name in a local or tailnet domain or in `hosts`, and this user's name replaced. */
export const scrubber = (hosts: ReadonlyArray<string>): ((text: string) => string) => {
	const named = hosts.length === 0 ? undefined : new RegExp(`(?<![${WORD.slice(1, -1)}.-])(?:${hosts.map(escapeRegExp).join("|")})(?![${WORD.slice(1, -1)}-])`, "gu");

	return (text) => {
		const cleaned = PRIVATE.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);

		return named === undefined ? cleaned : cleaned.replace(named, "<host>");
	};
};
