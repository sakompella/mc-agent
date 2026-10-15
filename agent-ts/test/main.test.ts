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
