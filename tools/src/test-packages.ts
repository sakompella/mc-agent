// bun tools/src/test-packages.ts < PATHS: prints, one per line, the packages tools/verify.sh tests whose TypeScript in the git index imports one of PATHS (repo paths, NUL-separated), directly or through other modules.
import { dirname, relative, resolve } from "node:path";

/** The packages `tools/verify.sh` tests, by their top directory; `mcsdk` is tested by `sandbox`. */
const PACKAGES = new Map([
	["core", "core"],
	["liveeval", "liveeval"],
	["run-viewer", "run-viewer"],
	["testbots", "testbots"],
	["tools", "tools"],
	["sandbox", "sandbox"],
	["mcsdk", "sandbox"],
]);

const packageOf = (path: string): string | undefined => PACKAGES.get(path.slice(0, path.indexOf("/")));

/** The packages with a module that imports one of `changed`, directly or through other modules. `imports` maps each module to the modules it imports, all as paths from the repo root. */
export const importingPackages = (imports: ReadonlyMap<string, readonly string[]>, changed: Iterable<string>): Set<string> => {
	const importers = new Map<string, string[]>();

	for (const [module, imported] of imports) for (const path of imported) importers.set(path, [...(importers.get(path) ?? []), module]);
	const reached = new Set<string>();
	const next = [...changed];

	for (let path = next.pop(); path !== undefined; path = next.pop()) {
		for (const module of importers.get(path) ?? []) {
			if (!reached.has(module)) next.push(module);
			reached.add(module);
		}
	}

	return new Set([...reached].flatMap((module) => packageOf(module) ?? []));
};

const transpilers = { ts: new Bun.Transpiler({ loader: "ts" }), tsx: new Bun.Transpiler({ loader: "tsx" }) };

/** The repo path `specifier`, imported from the directory `from` of the repo at `root`, names, as Bun resolves it; a relative specifier that does not resolve, such as a deleted file, names its own path. None for a module in `node_modules`, outside the repo, or a package that does not resolve. */
const resolvedIn = (root: string, from: string, specifier: string): string[] => {
	let resolved: string;

	try {
		resolved = Bun.resolveSync(specifier, from);
	} catch {
		if (!specifier.startsWith(".")) return [];
		resolved = resolve(from, specifier);
	}

	const path = relative(root, resolved);

	return path.startsWith("..") || path.includes("node_modules/") ? [] : [path];
};

const git = (root: string, args: readonly string[], stdin?: string): Buffer => {
	const ran = Bun.spawnSync(["git", ...args], { cwd: root, stdin: stdin === undefined ? "ignore" : Buffer.from(stdin) });

	if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")} exited ${ran.exitCode}: ${ran.stderr.toString()}`);

	return ran.stdout;
};

/** The content of each of `files` in the index of the repo at `root`, as `git cat-file --batch` gives it: a header line `OID blob SIZE`, the bytes, a newline. */
const staged = (root: string, files: readonly string[]): string[] => {
	const out = git(root, ["cat-file", "--batch"], files.map((file) => `:${file}\n`).join(""));
	const contents: string[] = [];

	for (let at = 0; at < out.length;) {
		const header = out.indexOf(10, at);
		const size = Number(out.subarray(at, header).toString().split(" ")[2]);

		contents.push(out.subarray(header + 1, header + 1 + size).toString());
		at = header + 2 + size;
	}

	return contents;
};

/** What each TypeScript file in the index of the repo at `root` imports, read from the index, so a commit's check sees what it commits; all as paths from the root. */
export const indexImports = (root: string): Map<string, string[]> => {
	const files = git(root, ["ls-files", "-z", "--", "*.ts", "*.tsx"])
		.toString()
		.split("\0")
		.filter((file) => file !== "");

	const contents = staged(root, files);

	return new Map(
		files.map((file, index) => {
			const scanned = transpilers[file.endsWith(".tsx") ? "tsx" : "ts"].scanImports((contents[index] ?? "").replace(/^#!.*/, ""));

			return [file, scanned.flatMap(({ path }) => resolvedIn(root, dirname(resolve(root, file)), path))];
		}),
	);
};

if (import.meta.main) {
	const changed = (await Bun.stdin.text()).split("\0").filter((file) => file !== "");

	for (const name of importingPackages(indexImports(resolve(import.meta.dir, "..", "..")), changed)) console.log(name);
}
