import { expect, test } from "bun:test";
import { join } from "node:path";

const EXIT_DEADLINE_MS = 10_000;

test(
	"a process that joins, leaves twice and fails one join exits without waiting for a socket close timer",
	async () => {
		const script = Bun.spawn(["bun", "run", "test/natural-exit.ts"], { cwd: join(import.meta.dir, ".."), stdout: "inherit", stderr: "inherit" });
		const killer = setTimeout(() => script.kill(), EXIT_DEADLINE_MS);

		const exitCode = await script.exited;
		clearTimeout(killer);

		expect(exitCode).toBe(0);
	},
	EXIT_DEADLINE_MS + 5_000,
);
