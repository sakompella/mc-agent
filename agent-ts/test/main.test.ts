import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const PROMPTS = join(import.meta.dir, "fixtures", "prompts");
const FRAME = readFileSync(join(import.meta.dir, "fixtures", "lava-start.png"));
const KEY = "fake-endpoint-key";

let frameId = 100;
const inputs: unknown[] = [];
let forwards = 0;
let replyDone = true;

const bridge = Bun.serve({
	port: 0,
	fetch: async (request) => {
		const path = new URL(request.url).pathname;
		if (request.headers.get("authorization") !== "Bearer fake-bridge-token") return new Response("no", { status: 401 });
		if (path === "/frame") return new Response(FRAME, { headers: { "X-Frame-Id": String((frameId += 1)), "X-Age-Ms": "20" } });
		if (path === "/stats") return Response.json({ frames_served: frameId });
		inputs.push(await request.json());
		return Response.json({ ok: true });
	},
});

const endpoint = Bun.serve({
	port: 0,
	fetch: async (request) => {
		const sent = await request.text();
		forwards += 1;
		const text = replyDone && forwards > 2 ? '{"control":"done","reason":"there"}' : '{"control":"forward","duration_ms":1000,"reason":"go"}';
		return Response.json(
			{ id: `msg_${forwards}`, model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: `plan ${forwards}`, signature: "sig" }, { type: "text", text }], usage: { input_tokens: 2, output_tokens: 40, output_tokens_details: { thinking_tokens: 12 } }, echo: sent.length },
			{ headers: { "request-id": `req_${forwards}` } },
		);
	},
});
afterAll(() => {
	bridge.stop(true);
	endpoint.stop(true);
});

const tokenFile = join(mkdtempSync(join(tmpdir(), "agent-ts-token-")), "token");
await Bun.write(tokenFile, "fake-bridge-token\n");

const agent = (args: string[], extraEnv: Record<string, string> = {}) =>
	Bun.spawn(["bun", MAIN, ...args, "--prompts-dir", PROMPTS, "--endpoint-url", `http://127.0.0.1:${endpoint.port}`, "--bridge-url", `http://127.0.0.1:${bridge.port}`, "--bridge-token-file", tokenFile], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, MODEL_API_KEY: KEY, ...extraEnv },
	});

async function finish(proc: Bun.Subprocess<"ignore", "pipe", "pipe">) {
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { stdout, stderr };
}

const filesIn = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : [join(dir, e.name)]));
const lines = (file: string) => readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("the agent process, with a fake bridge and a fake endpoint", () => {
	test("a finished run leaves a complete run directory, indexes itself, and retires its store", async () => {
		forwards = 0;
		replyDone = true;
		const root = mkdtempSync(join(tmpdir(), "agent-ts-main-"));
		const dir = join(root, "runs", "20261010-101500-gold-e2e");
		const store = join(root, "episode.sqlite");
		const run = await finish(agent(["walk to the gold block", "--seconds", "30", "--run-dir", dir, "--store", store], { CLEF_RUN_CONTEXT: JSON.stringify({ label: "e2e", scenario: "gold", family: "flat", seed: 3 }) }));
		expect(run.stdout.trim().split("\n").at(-1)).toBe("outcome: reached");
		expect(run.stderr).toContain("verified, deleted");
		expect(existsSync(store)).toBe(false);
		expect(existsSync(`${store}.steer`)).toBe(false);

		const names = readdirSync(dir).sort();
		expect(names).toEqual(["bridge_stats.jsonl", "calls.jsonl", "events.jsonl", "frames", "manifest.json", "steps.jsonl", "store.jsonl"]);
		const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
		expect(manifest).toMatchObject({
			run_id: "20261010-101500-gold-e2e",
			status: "finished",
			outcome: "reached",
			steps: 3,
			label: "e2e",
			context: { scenario: "gold", family: "flat", seed: 3 },
			store_deleted: true,
			store_export: { verified: true },
			model: { id: "claude-sonnet-5-5", request_fields: { thinking: { type: "adaptive", display: "summarized" } } },
		});
		expect(manifest.git === null || typeof manifest.git.commit === "string").toBe(true);
		expect(lines(join(dir, "calls.jsonl"))).toHaveLength(3);
		expect(lines(join(dir, "steps.jsonl")).map((l) => l.thinking_summary)).toEqual(["plan 1", "plan 2", "plan 3"]);
		expect(lines(join(dir, "bridge_stats.jsonl"))[0]).toMatchObject({ stats: { frames_served: expect.any(Number) } });
		expect(readdirSync(join(dir, "frames"))).toHaveLength(1);
		const index = lines(join(root, "runs", "index.jsonl"));
		expect(index).toHaveLength(1);
		expect(index[0]).toMatchObject({ run_id: "20261010-101500-gold-e2e", scenario: "gold", family: "flat", seed: 3, outcome: "reached", status: "finished" });
		for (const file of filesIn(dir)) if (!file.endsWith(".png")) expect(readFileSync(file, "utf8")).not.toContain(KEY);
	}, 60_000);

	test("--keep-store leaves the store of a finished run in place", async () => {
		forwards = 0;
		replyDone = true;
		const root = mkdtempSync(join(tmpdir(), "agent-ts-main-"));
		const dir = join(root, "runs", "20261010-121500-keep");
		const store = join(root, "episode.sqlite");
		const run = await finish(agent(["walk", "--seconds", "30", "--run-dir", dir, "--store", store, "--keep-store"]));
		expect(run.stdout.trim().split("\n").at(-1)).toBe("outcome: reached");
		expect(existsSync(store)).toBe(true);
		expect(existsSync(join(dir, "store.jsonl"))).toBe(false);
		expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"))).toMatchObject({ status: "finished", store_deleted: false, store_export: null });
	}, 60_000);

	test("a stopped run keeps its store, until --abandon exports it", async () => {
		forwards = 0;
		replyDone = false;
		inputs.length = 0;
		const root = mkdtempSync(join(tmpdir(), "agent-ts-main-"));
		const dir = join(root, "runs", "20261010-111500-abandon");
		const store = join(root, "episode.sqlite");
		const first = agent(["walk", "--seconds", "120", "--run-dir", dir, "--store", store]);
		const stderr = new Response(first.stderr).text();
		const started = Date.now();
		while (inputs.filter((b) => (b as { hold?: unknown }).hold).length < 2) {
			if (Date.now() - started > 30_000) throw new Error("the agent never sent its second pulse");
			await Bun.sleep(10);
		}
		first.kill("SIGKILL");
		await first.exited;
		await stderr;
		expect(existsSync(store)).toBe(true);
		expect(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).status).toBe("running");

		const abandoned = await finish(agent(["--resume", store, "--abandon"]));
		expect(abandoned.stderr).toContain("verified, deleted");
		expect(existsSync(store)).toBe(false);
		const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
		expect(manifest).toMatchObject({ status: "finished", outcome: "stopped", store_deleted: true, store_export: { verified: true } });
		expect(statSync(join(dir, "store.jsonl")).size).toBeGreaterThan(0);
		expect(readdirSync(join(dir, "frames")).length).toBeGreaterThan(0);
		expect(lines(join(root, "runs", "index.jsonl"))[0]).toMatchObject({ status: "finished", outcome: "stopped" });
	}, 90_000);
});
