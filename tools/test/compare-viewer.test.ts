import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rootsOf, start } from "../src/compare/server.ts";

const REPO = new URL("../../", import.meta.url).pathname;

const CLI = join(REPO, "tools/src/compare/cli.ts");

const SERVER = "run-viewer/server.py";

const FLAGS = "--host 127.0.0.1 --port {port} --runs-root {runs} --evals-root {evals} --decisions {decisions} --summaries-root {summaries} --no-summaries";

const RUN = "20261026-fixture";

let work = "";

let logs = "";

let altered = "";

const python = (repo: string): string => `python3 ${join(repo, SERVER)} ${FLAGS}`;

/** The caller's environment without its set settings, so every set keeps its BlueMap maps under `serverDir`. */
const isolated = (serverDir: string) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MC_") && !key.startsWith("LAMO_"))), MC_SERVER_DIR: serverDir });

/** The harness over a checkout whose sets keep their BlueMap maps under `serverDir`. By default there are none: the Python server has no task map and no `/maps/` route, so a set's real maps would differ from Python compared with itself. */
const compareIn = async (serverDir: string, ...flags: string[]) => {
	const child = Bun.spawn(["bun", CLI, "viewer", "--roots", logs, ...flags], { stdout: "pipe", stderr: "pipe", env: isolated(serverDir) });
	const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);

	return { output, code };
};

const compare = (...flags: string[]) => compareIn(join(work, "no-server"), ...flags);

const fixtureLogs = async (directory: string): Promise<void> => {
	const records = join(directory, "programming-runs", RUN, "records");
	await mkdir(records, { recursive: true });
	await mkdir(join(directory, "runs", RUN), { recursive: true });
	await mkdir(join(directory, "papercuts"), { recursive: true });
	await writeFile(join(records, "manifest.json"), JSON.stringify({ status: "done", startedAt: "2026-10-26T10:00:00.000Z", endedAt: "2026-10-26T10:05:00.000Z", objective: "fixture" }));
	const stamp = { run: RUN, execution: "x-1", span: "s1", sdk: "0.2.0", at: "2026-10-26T10:01:30.000Z" };
	await writeFile(join(records, "papercut.jsonl"), `${JSON.stringify({ stamp, report: { summary: "s", expected: "e", happened: "h" } })}\n`);
	await writeFile(join(directory, "runs", RUN, "result.json"), JSON.stringify({ task: "table", set: "lamo", end: "done", done: true, run_s: 12.5, time_to_done_s: 10, milestones: { table: 10 } }));
};

/** A copy of the Python server whose papercut offsets are wrong. */
const alteredRepo = async (directory: string): Promise<string> => {
	const copy = join(directory, "altered");
	await mkdir(join(copy, "run-viewer"), { recursive: true });

	for (const name of ["tools", "liveeval"]) await symlink(join(REPO, name), join(copy, name));

	for (const name of ["src", "node_modules", "tsconfig.json", "package.json"]) await symlink(join(REPO, "run-viewer", name), join(copy, "run-viewer", name));

	for (const name of ["server.py", "records.py", "live.py", "summaries.py", "tracks.py"]) await cp(join(REPO, "run-viewer", name), join(copy, "run-viewer", name));
	const source = await readFile(join(REPO, "run-viewer/papercuts.py"), "utf8");
	await writeFile(join(copy, "run-viewer/papercuts.py"), source.replace("(at - started_at) / 1000", "(at - started_at) / 2000"));

	return copy;
};

beforeAll(async () => {
	work = await mkdtemp(join(tmpdir(), "compare-test-"));
	logs = join(work, "logs");
	await fixtureLogs(logs);
	altered = await alteredRepo(work);
});

afterAll(() => rm(work, { recursive: true, force: true }));

test.skipIf(!Bun.which("python3"))(
	"a server compared with itself shows no difference, and every kind of answer was asked",
	async () => {
		const { output, code } = await compare("--old", python(REPO), "--new", python(REPO));
		expect(output).toContain("0 differences");
		expect(output).toMatch(/200×\d+/);
		expect(output).toMatch(/403×\d+/);
		expect(code).toBe(0);
	},
	60_000,
);

test.skipIf(!Bun.which("python3"))(
	"a changed server is found, and listing the difference with its reason accepts it",
	async () => {
		const changed = await compare("--old", python(REPO), "--new", python(altered));
		expect(changed.output).toContain("/api/papercuts#/body[0]/offsetS");
		expect(changed.code).toBe(1);

		const known = join(work, "known.json");
		const requests = ["/api/papercuts", "/api/papercuts?run=:run", "/api/papercuts (after decisions)", "/api/papercuts?run=:run (after decisions)"];
		await writeFile(known, JSON.stringify(requests.map((request) => ({ run: "*", path: `GET ${request}#/body[0]/offsetS`, reason: "a deliberate change", issue: 179 }))));
		const listed = await compare("--old", python(REPO), "--new", python(altered), "--known", known);
		expect(listed.output).not.toContain("known entries nothing matched");
		expect(listed.code).toBe(0);

		const left = { run: "*", path: "discovery#/runs (the root holds 0)", reason: "the root holds no other run", issue: 180 };
		await writeFile(known, JSON.stringify([{ run: RUN, reason: "a run the new server does not read", issue: 180 }, left]));
		const wholeRun = await compare("--old", python(REPO), "--new", python(altered), "--known", known);
		expect(wholeRun.output).toContain("every known entry matched");
		expect(wholeRun.code).toBe(0);
	},
	120_000,
);

const FAKE = join(REPO, "tools/test/fake-viewer.ts");

const fake = (mode: string): string => `bun ${FAKE} {port} ${mode}`;

const FAKE_SETTINGS = { lowres: { tileSize: [500, 500] }, startPos: [900, 115] };

test("two servers that both fail do not pass", async () => {
	const { output, code } = await compare("--new", fake("500"), "--old", fake("500"));
	expect(output).toContain("/api/runs#/unexpected-status");
	expect(code).toBe(1);
}, 60_000);

test("two servers that list no runs do not pass while the root holds one", async () => {
	const { output, code } = await compare("--new", fake("same"), "--old", fake("same"));
	expect(output).toContain("discovery#/runs (the root holds 1)");
	expect(code).toBe(1);
}, 60_000);

test("a different map tile is a difference", async () => {
	const { output } = await compare("--new", fake("changed"), "--old", fake("original"));
	expect(output).toContain("GET /api/sets/:set/maps/arena/tiles/1/x:x/z:z.png#/body/sha256");
}, 60_000);

test("a task map tile is compared with the file BlueMap wrote", async () => {
	const server = join(work, "server");
	const task = join(server, "server/bluemap/web/maps/task");
	await mkdir(join(task, "tiles/1/x1"), { recursive: true });
	await writeFile(join(task, "settings.json"), JSON.stringify(FAKE_SETTINGS));
	await writeFile(join(task, "tiles/1/x1/z0.png"), "original");

	const same = await compareIn(server, "--new", fake("original"), "--old", fake("original"));
	expect(same.output).not.toContain("/maps/task/");
	const changed = await compareIn(server, "--new", fake("changed"), "--old", fake("original"));
	expect(changed.output).toContain("GET /api/sets/:set/maps/task/tiles/1/x:x/z:z.png#/body/sha256");
}, 60_000);

test("a server that exits or never answers leaves no process and no copy behind", async () => {
	const scratch = await mkdtemp(join(work, "scratch-"));
	const pidFile = join(scratch, "pid");
	const before = process.env.TMPDIR;
	process.env.TMPDIR = scratch;

	try {
		for (const command of ["python3 -V", `bun ${FAKE} {port} hang ${pidFile}`]) {
			const failure = await Effect.runPromise(Effect.scoped(start("x", command, rootsOf(logs), REPO, 3)).pipe(Effect.flip));
			expect(failure._tag).toBe("StartFailed");
		}
	} finally {
		process.env.TMPDIR = before;
	}

	expect((await readdir(scratch)).filter((name) => name.startsWith("compare-"))).toEqual([]);
	expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
}, 60_000);
