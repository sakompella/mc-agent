import { expect, test } from "bun:test";
import { join } from "node:path";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");

test("--init with a file that cannot be read stops with a plain message, not a stack trace", async () => {
	const run = Bun.spawn(["bun", "run", MAIN, "--session", "--init", "/nonexistent/opening.txt"], { stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(run.stderr).text();
	expect(await run.exited).toBe(2);
	expect(stderr).toStartWith("--init: cannot read /nonexistent/opening.txt\n");
	expect(stderr).not.toContain("ENOENT");
});
