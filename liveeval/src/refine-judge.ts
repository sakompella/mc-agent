import { posix } from "node:path";
import { Schema } from "effect";
import { type Entry, Evidence, LEARNING_PATH, placeIn, SKILL_PATH, skillFiles, type Source } from "./library-files.ts";
import { type SkillChecks, type SkillPlace, skillSimFailures, skillTypeErrors } from "./skill-checks.ts";

/** How the refine step (ADR-0050) checks a proposed edit of the library before it lands: its path and size, its evidence, the fairness lint, and for a skill its program. */

/** The most edits one refine applies; the model is asked for no more, and any past it are refused. */
export const MAX_EDITS = 8;

/** The most a learning may hold, in lines and characters, and a skill. */
export const LEARNING_LIMITS = { lines: 40, chars: 3000 } as const;

export const SKILL_LIMITS = { lines: 200, chars: 10_000 } as const;

export const Edit = Schema.Struct({
	op: Schema.Literals(["add", "update", "retire"]),
	/** For `retire`: why, as `superseded by PATH` or `wrong: REASON`. */
	retired: Schema.optionalKey(Schema.String),
	path: Schema.String,
	description: Schema.optionalKey(Schema.String),
	run: Schema.optionalKey(Schema.String),
	prints: Schema.optionalKey(Schema.String),
	content: Schema.optionalKey(Schema.String),
	evidence: Schema.Array(Evidence),
	reason: Schema.String,
});

export type Edit = typeof Edit.Type;

/**
 * What a library must never hold (ADR-0030, ADR-0050): server-side access and what only the server or the debug screen knows, and the position of anything in a world, which
 * would also make a bench world's replay a test of memory. Each pattern says why it refuses. `prose` patterns, numbers that read as coordinates, check a learning's text and every
 * edit's description and evidence, not a program's code, where three numbers in a row are as often a list of angles.
 */
export const FAIRNESS_LINT: ReadonlyArray<{ readonly pattern: RegExp; readonly why: string; readonly prose?: true }> = [
	{ pattern: /\brcon\b/i, why: "names RCON" },
	{ pattern: /(^|[\s`"'(])\/(tp|teleport|give|gamemode|setblock|fill|summon|effect|time|weather|kill|locate|seed|execute|spawnpoint|setworldspawn)\b/im, why: "names a server command" },
	{ pattern: /\bseeds?\b/i, why: "names a world seed" },
	{ pattern: /\bF3\b/, why: "names the debug screen" },
	{ pattern: /\btelemetry\b|\bserver[ -]log/i, why: "names server telemetry or logs" },
	{ pattern: /\bt\d+-w\d+\b/i, why: "names a bench world" },
	{ pattern: /-?\d{2,6}(\.\d+)?\s*[, ]\s*-?\d{1,3}(\.\d+)?\s*[, ]\s*-?\d{2,6}(\.\d+)?\b/, why: "has coordinates (three numbers in a row)", prose: true },
	{ pattern: /\b[xz]\s*[=:]\s*-?\d{2,}/i, why: "has a coordinate", prose: true },
];

/** Why `prose` and `code` (a program, if the edit is a skill) are refused by the fairness lint; empty when they pass. */
export const fairnessFindings = (prose: string, code = ""): string[] =>
	FAIRNESS_LINT.flatMap(({ pattern, why, prose: proseOnly }) => (pattern.test(prose) || (proseOnly !== true && pattern.test(code)) ? [why] : []));

const fairnessRefusal = (prose: string, code = ""): string | null => {
	const findings = fairnessFindings(prose, code);

	return findings.length > 0 ? `fairness lint: ${findings.join("; ")}` : null;
};

export type Verdict = { readonly edit: Edit; readonly refused: string | null };

/** How edits are judged: who proposes them (the refine step, or a person adding a seed), and how a skill is checked. */
export type JudgeOptions = SkillChecks & { readonly source?: Source };

const oneLineOf = (text: string | undefined, most: number): boolean => text !== undefined && text.trim() !== "" && !text.includes("\n") && text.length <= most;

/** A run's id, the name of its directory: no room for prose, which the fairness lint would have to read. */
const RUN_ID = /^[\w.-]+$/;

/** Why `edit` may not touch the file it names, or null: an add names a new file and an update or retire an existing one, only a person changes a hand-written file, and evidence names runs by their ids, one of `runs` among them. */
const targetRefusal = (edit: Edit, existing: Entry | undefined, source: Source, runs: ReadonlySet<string>): string | null => {
	if (edit.op === "add" && existing !== undefined) return "adds a file the library has; update it instead";

	if (edit.op !== "add" && existing === undefined) return `${edit.op === "update" ? "updates" : "retires"} a file the library does not have`;

	if (source !== "hand-written" && existing?.source === "hand-written") return "the file is hand-written; only a person changes it";

	if (!edit.evidence.every((each) => RUN_ID.test(each.run))) return "evidence names each run by its id alone";

	if (source !== "hand-written" && !edit.evidence.some((each) => runs.has(each.run) && each.what.trim() !== "")) return `no evidence from the runs read (${[...runs].join(", ")})`;

	return null;
};

const retireRefusal = (edit: Edit, existing: Entry | undefined): string | null => {
	if (existing?.retired !== null) return "the file is already retired";

	if (!oneLineOf(edit.retired, 300)) return "a retire says why in one line: superseded by PATH, or wrong: REASON";

	return fairnessRefusal([edit.retired, ...edit.evidence.map((each) => each.what)].join("\n"));
};

/** Why an add or update's header and content are refused, or null: a one-line description, for a skill a one-line `run` and `prints`, the size limits and the fairness lint. */
const contentRefusal = (edit: Edit, learning: boolean): string | null => {
	const content = edit.content ?? "";

	if (!oneLineOf(edit.description, 200)) return "the description is not one line of at most 200 characters";

	if (!learning && (!oneLineOf(edit.run, 200) || !oneLineOf(edit.prints, 300))) return "a skill needs one line saying how to run it (run) and one saying what it prints (prints)";
	const limits = learning ? LEARNING_LIMITS : SKILL_LIMITS;

	if (content.trim() === "" || content.split("\n").length > limits.lines || content.length > limits.chars) return `the content is empty or over ${limits.lines} lines or ${limits.chars} characters`;
	const told = [edit.description, edit.run, edit.prints, ...edit.evidence.map((each) => each.what)].join("\n");

	return learning ? fairnessRefusal(`${told}\n${content}`) : fairnessRefusal(told, content);
};

/** Why a skill's program is refused, or null: it does not type-check against the SDK, or is broken in the game simulator. */
const programRefusal = (content: string, place: SkillPlace, checks: Required<SkillChecks>): string | null => {
	const errors = checks.typeErrors(content, place);

	if (errors !== "") return `does not type-check against the SDK: ${errors}`;
	const failures = checks.simFailures(content, place);

	return failures === "" ? null : `broken in the game simulator: ${failures}`;
};

/** The library skills `text`, the skill at `path`, imports by a relative path, each as its path without `.ts`. */
const relativeImports = (path: string, text: string): string[] =>
	[...text.matchAll(/(?:from|import)\s*\(?\s*["'](\.\.?\/[^"']+)["']/g)].map((match) => posix.join(posix.dirname(path), match[1] ?? "").replace(/\.ts$/, ""));

/** Why updating the skill at `path` to `content` is refused for the current skills that import it, or null: each of them must still type-check beside it. */
const dependentRefusal = (path: string, content: string, skills: ReadonlyMap<string, string>, retired: ReadonlySet<string>, checks: Required<SkillChecks>): string | null => {
	const after = new Map(skills).set(path, content);

	for (const [other, text] of after) {
		if (other === path || retired.has(other) || !relativeImports(other, text).includes(path.replace(/\.ts$/, ""))) continue;
		const errors = checks.typeErrors(text, placeIn(after, other));

		if (errors !== "") return `breaks ${other}, which imports it: ${errors}`;
	}

	return null;
};

/**
 * Each edit with why it is refused, or null for accepted: its path names a learning or a skill, an add names a new file and an update or retire an existing one, at most one edit
 * per path and `MAX_EDITS` in all, only a person changes a hand-written file, a retire says why in one line and names a file still current, a one-line description and
 * for a skill a one-line `run` and `prints`, evidence naming at least one of `runs` (a person's seed needs none), the size limits, the fairness lint, and a skill type-checks and
 * is not broken in the game simulator, beside the library's other skills and those of the edits accepted before it, and an update of a skill leaves the current skills that
 * import it type-checking.
 */
export const judge = (edits: readonly Edit[], library: readonly Entry[], runs: ReadonlySet<string>, options: JudgeOptions = {}): Verdict[] => {
	const present = new Map(library.map((entry) => [entry.path, entry]));
	const source = options.source ?? "refine";
	const checks: Required<SkillChecks> = { typeErrors: options.typeErrors ?? ((source, place) => skillTypeErrors(source, place)), simFailures: options.simFailures ?? skillSimFailures };
	const seen = new Set<string>();
	const skills = skillFiles(library);
	const retired = new Set(library.flatMap((entry) => (entry.retired === null ? [] : [entry.path])));

	const refusal = (edit: Edit, learning: boolean): string | null => {
		const existing = present.get(edit.path);
		const target = targetRefusal(edit, existing, source, runs);

		if (target !== null) return target;

		if (edit.op === "retire") return retireRefusal(edit, existing);

		if (learning) return contentRefusal(edit, learning);
		const content = edit.content ?? "";

		return (
			contentRefusal(edit, learning) ?? programRefusal(content, placeIn(skills, edit.path), checks) ?? (edit.op === "update" ? dependentRefusal(edit.path, content, skills, retired, checks) : null)
		);
	};

	return edits.map((edit, index): Verdict => {
		const learning = LEARNING_PATH.test(edit.path);

		if (index >= MAX_EDITS) return { edit, refused: `more than ${MAX_EDITS} edits` };

		if (!learning && !SKILL_PATH.test(edit.path)) return { edit, refused: "the path is not learnings/NAME.md or skills/NAME.ts (lower case, digits and dashes)" };

		if (seen.has(edit.path)) return { edit, refused: "another edit of this run names the same path" };
		seen.add(edit.path);
		const refused = refusal(edit, learning);

		if (refused === null && !learning) {
			if (edit.op === "retire") retired.add(edit.path);
			else skills.set(edit.path, edit.content ?? "");
		}

		return { edit, refused };
	});
};
