import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { GuiTimeline, Papercuts } from "../../src/wire.ts";

const FIXTURES = new URL("../../../sandbox/test/fixtures/", import.meta.url).pathname;

const REPLAY = new URL("../../../tools/test/fixtures/crafting.mcpr", import.meta.url).pathname;

const WITH_REPLAY = "20261122-003408-lamo_b-replay";

const MAIN = new URL("../../src/server/main.ts", import.meta.url).pathname;

const RUN = "live-161-c";

const REPL_ERA = "20261023-064841-lamo_b-early_game-3-pickaxe-programming";

let work = "";

let server: Bun.Subprocess | undefined;

let base = "";

beforeAll(async () => {
	work = await mkdtemp(join(tmpdir(), "viewer-server-test-"));
	const runs = join(work, "programming-runs");
	await cp(join(FIXTURES, "recorded-run"), join(runs, RUN), { recursive: true });
	await mkdir(join(runs, REPL_ERA, "records"), { recursive: true });
	await cp(join(FIXTURES, "repl-era-records/manifests", `${REPL_ERA}.json`), join(runs, REPL_ERA, "records/manifest.json"));
	await mkdir(join(work, "runs", RUN), { recursive: true });
	await mkdir(join(work, "runs", WITH_REPLAY, "replays"), { recursive: true });
	await cp(REPLAY, join(work, "runs", WITH_REPLAY, "replays", "lamo_b.mcpr"));
	await writeFile(join(work, "runs", WITH_REPLAY, "run.json"), JSON.stringify({ recordings: { replay: { file: "replays/lamo_b.mcpr", bytes: 2412, sources: [] } } }));
	await writeFile(
		join(work, "runs", RUN, "result.json"),
		JSON.stringify({
			task: "table",
			objective: "Craft a crafting table.",
			scenario: "early_game-0",
			family: "early_game",
			seed: 0,
			scene_digest: "d",
			set: "lamo",
			label: "fixture",
			player: "p",
			run_id: RUN,
			run_dir: RUN,
			seconds: 12.5,
			run_s: 12.5,
			paused_s: 0,
			unresumed_wait: false,
			end: "done",
			done: true,
			time_to_done_s: 10,
			milestones: { table: 10 },
			deaths: 0,
			server: null,
			status: "done",
			mode: "human",
		}),
	);
	const port = 20_000 + Math.floor(Math.random() * 20_000);
	base = `http://127.0.0.1:${port}`;
	server = Bun.spawn(
		[
			"bun",
			MAIN,
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--runs-root",
			runs,
			"--evals-root",
			join(work, "runs"),
			"--decisions",
			join(work, "decisions.jsonl"),
			"--summaries-root",
			join(work, "summaries"),
			"--no-summaries",
		],
		{ stdout: "pipe", stderr: "inherit" },
	);

	for (let tries = 0; tries < 100; tries++) {
		if (
			await fetch(`${base}/api/sets`).then(
				() => true,
				() => false,
			)
		)
			return;
		await Bun.sleep(100);
	}

	throw new Error("the viewer did not start");
}, 30_000);

afterAll(async () => {
	server?.kill();
	await server?.exited;
	await rm(work, { recursive: true, force: true });
});

test("the listing holds the recorded run and not the REPL-era one", async () => {
	const runs: Array<{ id: string }> = await (await fetch(`${base}/api/runs`)).json();

	expect(runs.map((run) => run.id)).toEqual([RUN]);
});

test("a REPL-era run is not found, and the answer names the tag that reads it", async () => {
	const answer = await fetch(`${base}/api/runs/${REPL_ERA}`);

	expect(answer.status).toBe(404);
	expect(await answer.text()).toContain("repl-era-readers-final");
});

test("a run answers with its evaluator row, and its ETag answers 304 until it changes", async () => {
	const answer = await fetch(`${base}/api/runs/${RUN}`);
	const run: { id: string; evaluator: { task: string; done: boolean } | null } = await answer.json();
	const etag = answer.headers.get("etag") ?? "";

	expect(run.id).toBe(RUN);
	expect(run.evaluator).toMatchObject({ task: "table", done: true });
	expect((await fetch(`${base}/api/runs/${RUN}`, { headers: { "If-None-Match": etag } })).status).toBe(304);
});

test("the papercuts page is the app's page, so a link to /papercuts?decision=fixed opens it", async () => {
	const page = await (await fetch(`${base}/papercuts?decision=fixed`)).text();

	expect(page).toBe(await (await fetch(`${base}/`)).text());
	expect(page).toContain("/entry.js");
	expect((await fetch(`${base}/papercuts.js`)).status).toBe(404);
});

test("a decision from another origin is refused, and one from the page becomes the report's decision", async () => {
	const papercuts = async () => Schema.decodeUnknownSync(Papercuts)(await (await fetch(`${base}/api/papercuts`)).json());
	const [report] = await papercuts();
	const decision = JSON.stringify({ report: report?.id, decision: "not-a-bug", reason: "seen", evidence: "the frames" });
	const post = (origin: string) => fetch(`${base}/api/papercuts/decisions`, { method: "POST", body: decision, headers: { "Content-Type": "application/json", Origin: origin } });

	expect((await post("http://elsewhere.example")).status).toBe(403);
	expect((await post(base)).status).toBe(200);
	const [decided] = await papercuts();
	expect(decided?.decision).toMatchObject({ decision: "not-a-bug" });
});

test("a run without a run record has no 3D world, and the answer says why", async () => {
	const answer = await fetch(`${base}/api/runs/${RUN}/scene`);

	expect(answer.status).toBe(404);
	expect(await answer.text()).toBe(`run ${RUN} has no run record`);
});

test("a run's replay answers with its GUI events, and a run without one says why", async () => {
	const timeline = Schema.decodeUnknownSync(GuiTimeline)(await (await fetch(`${base}/api/runs/${WITH_REPLAY}/gui`)).json());
	const answer = await fetch(`${base}/api/runs/${RUN}/gui`);

	expect(timeline.events.find((event) => event.kind === "open_screen")).toMatchObject({ menu: "minecraft:crafting" });
	expect(answer.status).toBe(404);
	expect(await answer.text()).toBe(`run ${RUN} has no run record`);
});

test("a request under a name the viewer is not served at is refused, whatever it asks, so a page that points its own name here reads nothing", async () => {
	const under = (host: string, init: RequestInit = {}) => fetch(`${base}/api/runs`, { ...init, headers: { Host: host, Origin: `http://${host}` } });
	const { port } = new URL(base);

	for (const host of [`evil.example:${port}`, "evil.example", "127.0.0.1.evil.example", "hp.ts.net.evil.example"]) {
		expect((await under(host)).status).toBe(403);
		expect((await under(host, { method: "POST" })).status).toBe(403);
	}

	for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `hp:${port}`, `100.64.0.7:${port}`, `hp.tail1234.ts.net:${port}`, `[::1]:${port}`]) expect((await under(host)).status).toBe(200);
	const { headers } = await fetch(`${base}/api/runs`);

	expect(headers.get("x-content-type-options")).toBe("nosniff");
	expect(headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
});
