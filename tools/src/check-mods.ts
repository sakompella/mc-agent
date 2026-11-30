import { join, basename } from "node:path";
import { Array as Arr, Console, Effect, FileSystem, Predicate, Schema } from "effect";
import { Argument, Command } from "effect/cli";
import { CHECKOUT, fail, runTool, type ToolFailed } from "./tool.ts";
import { Zip } from "./zip.ts";

const TOOL = "check-mods";

/** What the game and loader provide besides the mods. */
const BUILTIN: ReadonlyMap<string, string> = new Map([
	["minecraft", "1.21.11"],
	["fabricloader", "0.19.5"],
	["java", "21"],
]);

const Requirement = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

const Requirements = Schema.Record(Schema.String, Requirement);

/** The parts of a mod's fabric.mod.json that decide whether it loads. */
const ModMeta = Schema.Struct({
	id: Schema.String,
	version: Schema.String,
	provides: Schema.optional(Schema.Array(Schema.String)),
	depends: Schema.optional(Requirements),
	breaks: Schema.optional(Requirements),
	conflicts: Schema.optional(Requirements),
	jars: Schema.optional(Schema.Array(Schema.Struct({ file: Schema.String }))),
});

export interface Mod {
	readonly meta: Schema.Schema.Type<typeof ModMeta>;
	readonly origin: string;
}

/** Numeric parts and whether it is a pre-release; the build metadata after `+` does not count. */
export interface Version {
	readonly numbers: ReadonlyArray<number>;
	readonly prerelease: boolean;
}

export const parseVersion = (text: string): Version => {
	const core = text.split("+")[0] ?? "";
	const dash = core.indexOf("-");
	const release = dash < 0 ? core : core.slice(0, dash);
	const pre = dash < 0 ? "" : core.slice(dash + 1);

	return {
		numbers: release
			.split(".")
			.filter((part) => !["x", "X", "*"].includes(part))
			.map((part) => (/^\d+$/.test(part) ? Number(part) : 0)),
		prerelease: pre.replace(/^-+|-+$/g, "") !== "",
	};
};

export const compareVersions = (left: Version, right: Version): -1 | 0 | 1 => {
	const width = Math.max(left.numbers.length, right.numbers.length);

	for (let at = 0; at < width; at += 1) {
		const [one, other] = [left.numbers[at] ?? 0, right.numbers[at] ?? 0];

		if (one !== other) return one < other ? -1 : 1;
	}

	if (left.prerelease === right.prerelease) return 0;

	return left.prerelease ? -1 : 1;
};

const startsWith = (have: ReadonlyArray<number>, want: ReadonlyArray<number>): boolean => want.every((part, at) => have[at] === part);

const matchTerm = (have: string, term: string): boolean => {
	const [, operator = "", want = ""] = /^(>=|<=|>|<|=|~|\^)?(.*)$/s.exec(term) ?? [];

	if (want === "*" || want === "") return true;

	const [now, wanted] = [parseVersion(have), parseVersion(want)];

	if (/(^|\.)[xX*]($|\.)/.test(want)) return startsWith(now.numbers, wanted.numbers);

	const order = compareVersions(now, wanted);

	switch (operator) {
		case ">=":
			return order >= 0;
		case "<=":
			return order <= 0;
		case ">":
			return order > 0;
		case "<":
			return order < 0;
		case "~":
			return order >= 0 && startsWith(now.numbers.slice(0, Math.max(wanted.numbers.length - 1, 1)), wanted.numbers.slice(0, Math.max(wanted.numbers.length - 1, 1)));
		case "^":
			return order >= 0 && startsWith(now.numbers.slice(0, 1), wanted.numbers.slice(0, 1));
		default:
			return order === 0;
	}
};

/** Whether `have` meets one requirement (space-separated terms) or any of a list of them. */
export const satisfies = (have: string, requirement: string | ReadonlyArray<string>): boolean =>
	Arr.ensure(requirement).some((option) =>
		option
			.split(/\s+/)
			.filter((term) => term !== "")
			.every((term) => matchTerm(have, term)),
	);

const NESTED = " > ";

/** Every id and alias the loader would see, with its version, plus a problem for each duplicate top-level id. */
const presentMods = (mods: ReadonlyArray<Mod>, problems: Array<string>): ReadonlyMap<string, string> => {
	const present = new Map(BUILTIN);

	for (const { meta, origin } of mods) {
		if (present.has(meta.id) && !BUILTIN.has(meta.id) && !origin.includes(NESTED)) problems.push(`duplicate id ${meta.id} (${origin})`);

		if (!present.has(meta.id)) present.set(meta.id, meta.version);

		for (const alias of meta.provides ?? []) if (!present.has(alias)) present.set(alias, meta.version);
	}

	return present;
};

/** The missing or mismatched dependencies of one mod. */
const dependencyProblems = ({ meta, origin }: Mod, present: ReadonlyMap<string, string>): ReadonlyArray<string> => {
	const tag = origin.includes(NESTED) ? "note (nested, Loader skips it)" : "";

	return Object.entries(meta.depends ?? {}).flatMap(([dependency, requirement]) => {
		const have = present.get(dependency);

		if (have === undefined) return [`${tag || "MISSING"} ${dependency} ${requirementText(requirement)}  needed by ${meta.id} (${origin})`];

		return satisfies(have, requirement) ? [] : [`${tag || "VERSION"} ${dependency} ${have} !~ ${requirementText(requirement)}  needed by ${meta.id}`];
	});
};

/** The mods present that one mod breaks or conflicts with. */
const breakProblems = ({ meta }: Mod, present: ReadonlyMap<string, string>): ReadonlyArray<string> =>
	(["breaks", "conflicts"] as const).flatMap((kind) =>
		Object.entries(meta[kind] ?? {}).flatMap(([dependency, requirement]) => {
			const have = present.get(dependency);

			return have !== undefined && satisfies(have, requirement) ? [`${kind.toUpperCase()} ${meta.id} ${kind} ${dependency} ${have} (rule ${requirementText(requirement)})`] : [];
		}),
	);

/** The problems of a set of mods: missing or mismatched dependencies, breaks and duplicate ids, as Fabric Loader would meet them. */
export const problemsOf = (mods: ReadonlyArray<Mod>): ReadonlyArray<string> => {
	const problems: Array<string> = [];
	const present = presentMods(mods, problems);

	for (const mod of mods) problems.push(...dependencyProblems(mod, present), ...breakProblems(mod, present));

	return problems;
};

/** A requirement as Python's `str` shows it: a text, or a list in brackets. */
const requirementText = (requirement: string | ReadonlyArray<string>): string => (Predicate.isString(requirement) ? requirement : `[${requirement.map((option) => `'${option}'`).join(", ")}]`);

/** The JSON text with raw control characters inside its strings escaped, as the loader's parser reads it. */
const escapeControls = (text: string): string => {
	let out = "";
	let inString = false;
	let escaped = false;

	for (const char of text) {
		out += inString && !escaped && char.charCodeAt(0) < 0x20 ? `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}` : char;

		if (inString && escaped) escaped = false;
		else if (inString && char === "\\") escaped = true;
		else if (char === '"') inString = !inString;
	}

	return out;
};

/** The mod in a jar and every mod nested in it (Jar-in-Jar), each with where it came from. */
export const modsInJar = (data: Uint8Array, origin: string): Effect.Effect<ReadonlyArray<Mod>, ToolFailed> =>
	Effect.gen(function* () {
		const zip = yield* Effect.try({ try: () => Zip.read(data), catch: (error) => fail(TOOL, `${origin}: ${String(error)}`) });

		if (!zip.has("fabric.mod.json")) return [];

		const meta = yield* Effect.try({ try: () => escapeControls(zip.file("fabric.mod.json").toString("utf8")), catch: (error) => fail(TOOL, `${origin}: ${String(error)}`) }).pipe(
			Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(ModMeta))),
			Effect.mapError((error) => (Predicate.isTagged(error, "ToolFailed") ? error : fail(TOOL, `${origin}: fabric.mod.json: ${error.message}`))),
		);

		const nested = yield* Effect.forEach(meta.jars ?? [], (jar) => modsInJar(zip.file(jar.file), `${origin}${NESTED}${basename(jar.file)}`));

		return [{ meta, origin }, ...nested.flat()];
	});

export interface Report {
	readonly name: string;
	readonly topLevel: number;
	readonly total: number;
	readonly problems: ReadonlyArray<string>;
}

export const checkInstance = (instance: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		const jars = (yield* fs.readDirectory(join(instance, "mods")).pipe(
			Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])),
			Effect.mapError((error) => fail(TOOL, error.message)),
		))
			.filter((name) => name.endsWith(".jar"))
			.toSorted();

		const mods = (yield* Effect.forEach(jars, (jar) =>
			fs.readFile(join(instance, "mods", jar)).pipe(
				Effect.orDie,
				Effect.flatMap((data) => modsInJar(data, jar)),
			),
		)).flat();

		return { name: basename(instance), topLevel: mods.filter((mod) => !mod.origin.includes(NESTED)).length, total: mods.length, problems: problemsOf(mods) } satisfies Report;
	});

/** Notes about nested mods do not fail the check. */
export const failed = (report: Report): boolean => report.problems.some((problem) => !problem.startsWith("note"));

if (import.meta.main) {
	const command = Command.make("check-mods", { instances: Argument.String("instance").pipe(Argument.variadic()) }, ({ instances }) =>
		Effect.gen(function* () {
			const names = instances.length === 0 ? ["sodium-min"] : instances;
			let broken = false;

			for (const name of names) {
				const report = yield* checkInstance(join(CHECKOUT, "client", name));

				broken ||= failed(report);
				yield* Console.log(`${report.name}: ${report.topLevel} top-level mods, ${report.total} incl. nested`);
				yield* Console.log(report.problems.length === 0 ? "  OK: no missing deps or mismatches" : report.problems.map((problem) => `  ${problem}`).join("\n"));
			}

			if (broken) yield* Effect.sync(() => void (process.exitCode = 1));
		}),
	);

	runTool(Command.run(command, { version: "0.0.0" }));
}
