import { Remote } from "@lamo/tools/remote";
import type { GameSet } from "@lamo/tools/site";
import { Effect, FileSystem, Option } from "effect";

/** Settings that change what the agent sees or how its input lands; a run in which one differs is not comparable with the others (#163). */
const GUARDED = new Set(["fov", "gamma", "renderDistance", "guiScale"]);

const KEY_BIND_PREFIX = "key_";

export const STATUS = "options-changed";

export type Options = Readonly<Record<string, string>>;

/** The guarded settings of an options file's text: `name:value` lines naming a guarded setting or a key bind, as the game wrote them. */
export const guarded = (text: string): Options =>
	Object.fromEntries(
		text.split(/\r\n|\n|\r/).flatMap((line) => {
			const colon = line.indexOf(":");
			const name = colon < 0 ? line : line.slice(0, colon);

			return GUARDED.has(name) || name.startsWith(KEY_BIND_PREFIX) ? [[name, colon < 0 ? "" : line.slice(colon + 1)] as const] : [];
		}),
	);

/** The client's options file and the files that judge it, all on this host but the options of a client on another. */
export interface OptionsFiles {
	readonly template: string;
	readonly baseline: string;
	readonly options: string;
}

export const optionsFiles = (root: string, set: GameSet): OptionsFiles => ({
	template: `${root}/client/options.template.txt`,
	baseline: `${root}/run/client/${set.name}/options.baseline.txt`,
	options: set.clientSsh === undefined ? `${root}/run/client/${set.name}/instance/options.txt` : `${set.clientDir ?? ""}/run/client/${set.name}/instance/options.txt`,
});

/** The guarded settings of the set's client, read on its host; none where the file cannot be had. */
const fetchOptions = (files: OptionsFiles) => Remote.use((remote) => remote.read("client", files.options)).pipe(Effect.map(guarded), Effect.option);

const readLocal = (path: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;

		return (yield* fs.exists(path)) ? Option.some(guarded(yield* fs.readFileString(path))) : Option.none<Options>();
	});

/**
 * The guarded settings the client should have: those it had when first seen standard, kept in the baseline, so a run that changed one is
 * not taken for the new normal by the next. The first run on a client that agrees with the template stores them.
 */
export const expected = (files: OptionsFiles) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const current = yield* fetchOptions(files);

		if (Option.isNone(current)) return Option.none<Options>();
		const stored = yield* readLocal(files.baseline);

		if (Option.isSome(stored)) return stored;
		const template = Option.getOrElse(yield* readLocal(files.template), () => ({}));

		if (Object.entries(template).every(([name, value]) => current.value[name] === value)) {
			yield* fs.makeDirectory(files.baseline.slice(0, files.baseline.lastIndexOf("/")), { recursive: true });
			yield* fs.writeFileString(
				files.baseline,
				Object.entries(current.value)
					.map(([name, value]) => `${name}:${value}\n`)
					.join(""),
			);
		}

		return current;
	});

/**
 * The settings that differ after the run from `before` and from the template, which names the ones it sets: sorted names. Nothing is known
 * of a client whose file was not there before; a local file gone afterwards is `options.txt`; a remote one that cannot be read is unknown.
 */
export const changedByRun = (files: OptionsFiles, remote: boolean, before: Option.Option<Options>) =>
	Effect.gen(function* () {
		const after = yield* fetchOptions(files);

		if (Option.isNone(before) || (Option.isNone(after) && remote)) return [];

		if (Option.isNone(after)) return ["options.txt"];
		const wanted = { ...before.value, ...Option.getOrElse(yield* readLocal(files.template), () => ({})) };
		const names = new Set([...Object.keys(wanted), ...Object.keys(after.value)]);

		return [...names].filter((name) => wanted[name] !== after.value[name]).toSorted();
	});
