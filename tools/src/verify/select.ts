import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { PACKAGES, packageOf } from "../test-packages.ts";

/** What a set of changed paths asks the checks to cover. */
export type Selection = {
	/** The TS packages to type-check and, in the merge gate, to test. */
	readonly packages: Set<string>;
	/** The Gradle projects to lint with detekt and build: `mod`, `server-plugin`. */
	readonly gradle: Set<string>;
	/** True when the merge gate runs `training/`'s Python tests. */
	readonly training: boolean;
	/** True when a lint or format config changed, so every TypeScript file is linted. */
	readonly allTs: boolean;
	readonly ts: string[];
	readonly kotlin: string[];
	readonly shell: string[];
};

const LINT_CONFIGS = new Set([".oxlintrc.json", ".oxfmtrc.json"]);

const LOCKS = new Set(["package.json", "bun.lock"]);

const FLAKE = new Set(["flake.nix", "flake.lock"]);

const GRADLE = ["mod", "server-plugin"];

/** The directories `training/`'s tests read: its own, mcsdk's README, failures and types, and the sandbox's agent docs, prompts, tool definitions and type checker. */
const TRAINING_READS = ["training/", "mcsdk/", "sandbox/"];

/** Files a type check reads; the tests may read any file of their package. */
const typeChecked = (file: string): boolean => /\.(ts|tsx|json)$/.test(file) || file.endsWith("/bun.lock");

const packagesOf = (file: string, staged: boolean, workspaces: readonly string[]): readonly string[] => {
	if (LINT_CONFIGS.has(file) || file.startsWith("tools/oxlint/")) return [];

	if (LOCKS.has(file)) return workspaces;

	if (FLAKE.has(file)) return [...PACKAGES.values()];
	const found = file.includes("/") ? packageOf(file) : undefined;

	return found !== undefined && (!staged || typeChecked(file)) ? [found] : [];
};

const gradleOf = (file: string): readonly string[] => (file === "detekt.yml" ? GRADLE : GRADLE.filter((project) => file.startsWith(`${project}/`)));

/** Chooses checks from `changed`, every changed path, deleted ones included, and `present`, those still in the tree, which alone go to the file linters. `staged` is the pre-commit mode, where only a package's type-checked files select it and nothing selects `training`. */
export const select = (changed: readonly string[], present: readonly string[], staged: boolean, workspaces: readonly string[]): Selection => {
	const selection: Selection = {
		packages: new Set(),
		gradle: new Set(),
		training: !staged && changed.some((file) => FLAKE.has(file) || TRAINING_READS.some((dir) => file.startsWith(dir))),
		allTs: changed.some((file) => LINT_CONFIGS.has(file) || LOCKS.has(file) || file.startsWith("tools/oxlint/")),
		ts: [],
		kotlin: [],
		shell: [],
	};

	for (const file of changed) {
		for (const name of packagesOf(file, staged, workspaces)) selection.packages.add(name);

		for (const project of gradleOf(file)) selection.gradle.add(project);
	}

	for (const file of present) {
		if (/\.tsx?$/.test(file)) selection.ts.push(file);
		else if (/\.kts?$/.test(file)) selection.kotlin.push(file);
		else if (file.endsWith(".sh") || file.startsWith("tools/git-hooks/")) selection.shell.push(file);
	}

	return selection;
};

const Manifest = Schema.Struct({ workspaces: Schema.optionalKey(Schema.Struct({ packages: Schema.Array(Schema.String) })) });

/** The Bun workspace packages of the checkout at `root`, which its root `package.json` and `bun.lock` install. */
export const workspaces = (root: string): readonly string[] => Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(readFileSync(join(root, "package.json"), "utf8")).workspaces?.packages ?? [];
