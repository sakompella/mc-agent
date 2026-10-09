import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHILD = join(import.meta.dir, "fixtures", "episode-child.ts");
const FORWARDS = 6;

const holds = (file: string) =>
	(existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []).map((l) => JSON.parse(l) as { hold?: string[] }).filter((b) => b.hold);

async function finish(proc: Bun.Subprocess<"ignore", "pipe", "pipe">) {
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { stdout, stderr };
}

const spawnChild = (store: string, inputs: string, env: Record<string, string> = {}) =>
	Bun.spawn(["bun", CHILD, store, inputs], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });

test("a process killed with SIGKILL mid-episode resumes from the same storage and finishes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-ts-resume-"));
	const store = join(dir, "episode.sqlite");
	const inputs = join(dir, "inputs.jsonl");

	const first = spawnChild(store, inputs);
	const stderrFirst = new Response(first.stderr).text();
	const started = Date.now();
	while (holds(inputs).length < 3) {
		if (Date.now() - started > 30_000) throw new Error("the first process never reached step 3");
		await Bun.sleep(10);
	}
	first.kill("SIGKILL");
	await first.exited;
	expect(await stderrFirst).toContain("episode started");
	const sentBeforeKill = holds(inputs).length;
	expect(sentBeforeKill).toBeGreaterThanOrEqual(3);
	expect(sentBeforeKill).toBeLessThan(FORWARDS);

	const second = await finish(spawnChild(store, inputs));
	expect(second.stderr).toContain("episode resumed");
	expect(second.stdout.trim().split("\n").at(-1)).toBe("outcome: reached");

	expect(holds(inputs)).toHaveLength(FORWARDS);

	const lines = readFileSync(`${store}.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { control: string; error: string | null });
	expect(lines.map((l) => l.control)).toEqual([...Array(FORWARDS).fill("forward"), "done"]);
	expect(lines.every((l) => l.error === null)).toBe(true);
}, 60_000);

test("a finished episode opened again reports its outcome and sends nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-ts-resume-"));
	const store = join(dir, "episode.sqlite");
	const inputs = join(dir, "inputs.jsonl");
	const run = await finish(spawnChild(store, inputs));
	expect(run.stdout.trim()).toBe("outcome: reached");
	const sent = readFileSync(inputs, "utf8");
	const again = await finish(spawnChild(store, inputs));
	expect(again.stdout.trim()).toBe("outcome: reached");
	expect(readFileSync(inputs, "utf8").split("\n").filter((l) => l.includes("hold"))).toHaveLength(FORWARDS);
	expect(readFileSync(inputs, "utf8").startsWith(sent.trimEnd())).toBe(true);
}, 60_000);

test("a process killed while a pulse is in flight resumes, delivers that pulse's done event, and sends nothing twice", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-ts-resume-"));
	const store = join(dir, "episode.sqlite");
	const inputs = join(dir, "inputs.jsonl");
	const env = { FORWARDS: "4", PULSE_MS: "1000" };

	const first = spawnChild(store, inputs, env);
	const stderrFirst = new Response(first.stderr).text();
	const started = Date.now();
	while (holds(inputs).length < 2) {
		if (Date.now() - started > 30_000) throw new Error("the first process never sent its second pulse");
		await Bun.sleep(5);
	}
	first.kill("SIGKILL");
	await first.exited;
	await stderrFirst;
	expect(holds(inputs)).toHaveLength(2);

	const second = await finish(spawnChild(store, inputs, env));
	expect(second.stderr).toContain("episode resumed");
	expect(second.stdout.trim().split("\n").at(-1)).toBe("outcome: reached");
	expect(holds(inputs)).toHaveLength(4);
	expect(second.stderr).toContain("done events: 4");

	const lines = readFileSync(`${store}.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { control: string; error: string | null });
	expect(lines.map((l) => l.control)).toEqual(["forward", "forward", "forward", "forward", "done"]);
}, 60_000);
