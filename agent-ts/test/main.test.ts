import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");

test("--init with a file that cannot be read stops with a plain message, not a stack trace", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "--session", "--init", "/nonexistent/opening.txt"], { stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("--init: cannot read /nonexistent/opening.txt\n");
	expect(stderr).not.toContain("ENOENT");
});

test("a missing Anthropic variable stops a live run with a plain message before it reads the bridge, not a stack trace", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--seconds", "1"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).not.toBe(0);
	expect(stderr).toStartWith("ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set in the repo root .env\n");
	expect(stderr).not.toContain(" at ");
});

test("the old --movement decider stops with a message that names the flags that replace it", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--movement", "decider"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toContain("--mode cruise --instinct decider");
});

test("--instinct mercury is a known instinct: the run goes on to the Anthropic variables check", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mode", "cruise", "--instinct", "mercury"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set in the repo root .env\n");
});

test("--instinct decider-flash is a known instinct: the run goes on to the Anthropic variables check", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mode", "cruise", "--instinct", "decider-flash"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set in the repo root .env\n");
});

test("an unknown action mode stops with a plain message", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mode", "fast"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("--mode must be one of cruise, careful\n");
});

test("the mind accepts both aliases and arbitrary model ids before checking endpoint variables", async () => {
	for (const mind of ["opus", "sonnet", "claude-haiku-5-5", "custom/model-v2", "gpt-6-luna"]) {
		const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mind", mind], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
		const stderr = await new Response(run.stderr).text();
		expect(await run.exited).toBe(2);
		expect(stderr).toStartWith("ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set in the repo root .env\n");
	}
});

test("an empty mind stops with a plain message", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mind", " "], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("--mind must be a non-empty model id or opus|sonnet\n");
});

test("--mind-observe-seconds is optional and limited to 1–300 seconds", async () => {
	const stderrOf = async (seconds: string) => {
		const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--mind-observe-seconds", seconds], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
		const stderr = await new Response(run.stderr).text();
		expect(await run.exited).toBe(2);

		return stderr;
	};

	for (const bad of ["0", "301", "NaN", "Infinity", "nope"]) expect(await stderrOf(bad)).toContain("--mind-observe-seconds must be a number from 1 to 300");

	for (const valid of ["1", "1.5", "300"]) expect(await stderrOf(valid)).toContain("ANTHROPIC_BASE_URL");
});

test("a --png-level outside the integers 0 to 9 stops with a plain message; one inside goes on to the Anthropic variables check", async () => {
	const stderrOf = async (level: string) => {
		const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--png-level", level], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
		const stderr = await new Response(run.stderr).text();
		expect(await run.exited).toBe(2);

		return stderr;
	};

	for (const bad of ["10", "1.5", "01", "x"]) expect(await stderrOf(bad)).toStartWith("--png-level must be an integer from 0 to 9\n");
	expect(await stderrOf("9")).toContain("ANTHROPIC_BASE_URL");
});

test("--search-guidance is opt-in and accepted before any bridge or model call", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "walk forward", "--search-guidance"], { cwd: tmpdir(), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY must be set in the repo root .env\n");
});
