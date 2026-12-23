import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Schema } from "effect";
import type { SkillPlace } from "./skill-checks.ts";

/** The library's files (ADR-0050): their paths, their header and body, reading them back from a working tree, and the index runs read first. */

export const LEARNING_PATH = /^learnings\/[a-z0-9][a-z0-9-]{0,60}\.md$/;

export const SKILL_PATH = /^skills\/[a-z0-9][a-z0-9-]{0,60}\.ts$/;

export const Evidence = Schema.Struct({ run: Schema.String, what: Schema.String });

export type Evidence = typeof Evidence.Type;

/** The files below `root`, as paths relative to it, sorted; none when `root` does not exist. */
export const filesBelow = (root: string): string[] =>
	existsSync(root)
		? readdirSync(root, { recursive: true, withFileTypes: true })
				.flatMap((entry) => (entry.isFile() ? [relative(root, join(entry.parentPath, entry.name))] : []))
				.sort()
		: [];

/** Who wrote a library file: the refine step, from runs, or a person (a seed, which refine never changes). */
export type Source = "refine" | "hand-written";

/**
 * A file of the library: its path in the repository, its header (a one-line description, for a skill how to run it and what it prints, who wrote it, why it was retired
 * if it was, and the evidence: runs and what happened there), and its body. Both kinds carry the same header: a learning as front matter, a skill as comment lines, so `cat` shows it first.
 */
export type Entry = {
	readonly path: string;
	readonly description: string;
	readonly source: Source;
	readonly run: string | null;
	readonly prints: string | null;
	/** Why the file no longer holds, with the run that showed it (`superseded by PATH (RUN)`, `wrong: REASON (RUN)`); null while it is current. A retired file is kept. */
	readonly retired: string | null;
	readonly evidence: readonly Evidence[];
	readonly body: string;
};

const SOURCES: readonly Source[] = ["refine", "hand-written"];

const EVIDENCE_LINE = /^- (\S+): (.*)$/;

const SKILL_HEADER_END = "// (end of header)";

const oneLine = (text: string): string => text.replaceAll("\n", " ").trim();

const headerLines = (entry: Omit<Entry, "path" | "body">): string[] => [
	`description: ${oneLine(entry.description)}`,
	...(entry.run === null ? [] : [`run: ${oneLine(entry.run)}`]),
	...(entry.prints === null ? [] : [`prints: ${oneLine(entry.prints)}`]),
	`source: ${entry.source}`,
	...(entry.retired === null ? [] : [`retired: ${oneLine(entry.retired)}`]),
	"evidence:",
	...entry.evidence.map((each) => `- ${each.run}: ${oneLine(each.what)}`),
];

/** A library file's text: for a learning, front matter and the note; for a skill, the header as `//` lines, then the program. */
export const entryFile = (entry: Entry): string =>
	entry.path.endsWith(".md")
		? `---\n${headerLines(entry).join("\n")}\n---\n\n${entry.body.trim()}\n`
		: `${headerLines(entry)
				.map((line) => `// ${line}`)
				.join("\n")}\n${SKILL_HEADER_END}\n${entry.body.trim()}\n`;

/** The library's skill files by path, retired ones too, which runs get under `/library/skills` all the same. */
export const skillFiles = (library: readonly Entry[]): Map<string, string> => new Map(library.flatMap((entry) => (entry.path.endsWith(".ts") ? [[entry.path, entryFile(entry)] as const] : [])));

/** Where the skill at `path` is checked: beside the other skill files of `skills`, which it may import as it runs under `/library/skills`. */
export const placeIn = (skills: ReadonlyMap<string, string>, path: string): SkillPlace => ({ path, beside: [...skills].flatMap(([other, text]) => (other === path ? [] : [{ path: other, text }])) });

/** A library file read back into its parts; a file without the header is all body, with no description, and counts as the refine step's. */
export const parseEntry = (path: string, content: string): Entry => {
	const skill = path.endsWith(".ts");
	const end = content.indexOf(`\n${SKILL_HEADER_END}\n`);
	const front = skill ? null : /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(content);

	const parts = skill
		? end === -1
			? null
			: {
					header: content
						.slice(0, end)
						.split("\n")
						.map((line) => line.replace(/^\/\/ ?/, "")),
					body: content.slice(end + SKILL_HEADER_END.length + 2),
				}
		: front === null
			? null
			: { header: (front[1] ?? "").split("\n"), body: front[2] ?? "" };

	if (parts === null) return { path, description: "", source: "refine", run: null, prints: null, retired: null, evidence: [], body: content };
	const value = (key: string): string | null => parts.header.find((line) => line.startsWith(`${key}: `))?.slice(key.length + 2) ?? null;

	return {
		path,
		description: value("description") ?? "",
		source: SOURCES.find((each) => each === value("source")) ?? "refine",
		run: value("run"),
		prints: value("prints"),
		retired: value("retired"),
		evidence: parts.header.flatMap((line) => {
			const match = EVIDENCE_LINE.exec(line);

			return match === null ? [] : [{ run: match[1] ?? "", what: match[2] ?? "" }];
		}),
		body: parts.body,
	};
};

/** The library's entries as its working tree has them. */
export const readLibrary = (repo: string): Entry[] =>
	[...filesBelow(join(repo, "learnings")).map((path) => `learnings/${path}`), ...filesBelow(join(repo, "skills")).map((path) => `skills/${path}`)].flatMap((path) =>
		LEARNING_PATH.test(path) || SKILL_PATH.test(path) ? [parseEntry(path, readFileSync(join(repo, path), "utf8"))] : [],
	);

const WRITERS: Record<Source, string> = { refine: "from", "hand-written": "hand-written" };

/**
 * The library's index, `README.md`, which a run's agent reads first: each current file, what it is for, for a skill how to run it and what it prints, and who wrote it (the
 * refine step from runs, a run's agent, or a person); then the retired files, kept with why they no longer hold.
 */
export const indexOf = (entries: readonly Entry[]): string => {
	const from = (entry: Entry): string =>
		entry.source === "hand-written" ? WRITERS["hand-written"] : `${WRITERS[entry.source]} ${[...new Set(entry.evidence.map((each) => each.run))].join(", ") || "no run"}`;

	const line = (entry: Entry): string =>
		[
			`- \`${entry.path}\`: ${entry.description || "(no description)"} (${from(entry)})`,
			...(entry.path.endsWith(".ts") ? [`  - run: \`${entry.run ?? `bun run /library/${entry.path}`}\``, `  - prints: ${entry.prints ?? "(not stated)"}`] : []),
			...(entry.retired === null ? [] : [`  - retired: ${entry.retired}`]),
		].join("\n");

	const section = (title: string, list: readonly Entry[]): string[] => [`## ${title}`, "", ...(list.length === 0 ? ["(none yet)"] : list.map(line)), ""];
	const current = entries.filter((entry) => entry.retired === null);
	const retired = entries.filter((entry) => entry.retired !== null);

	return [
		"# Library",
		"",
		"Notes and programs kept from earlier runs: written by a review after each run from what happened in it, or written by hand; each file says which, and names the runs it came from.",
		"Read a note with `cat /library/learnings/NAME.md`. Each program starts with a header saying what it does, how to run it and what it prints; run it as its header says, or copy it into `/work/code` to change it.",
		"",
		...section(
			"Learnings",
			current.filter((entry) => entry.path.startsWith("learnings/")),
		),
		...section(
			"Skills",
			current.filter((entry) => entry.path.startsWith("skills/")),
		),
		...(retired.length === 0 ? [] : section("Retired (kept, with why they no longer hold)", retired)),
	].join("\n");
};
