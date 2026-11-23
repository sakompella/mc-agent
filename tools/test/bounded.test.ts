import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BOUNDED = join(import.meta.dir, "..", "bounded.sh");

const scoped = (args: readonly string[], env: { readonly [name: string]: string } = {}) => Bun.spawnSync([BOUNDED, ...args], { env: { ...process.env, ...env }, stderr: "pipe" });

const available = Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "true"], { stderr: "ignore" }).exitCode === 0;

test.skipIf(!available)("a command runs in a scope with the memory, swap and task limits, and its output and exit code come through", () => {
	const limits = scoped(["bash", "-c", 'cd "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)" && cat memory.max memory.swap.max pids.max; exit 3']);

	expect(limits.stdout.toString().split("\n")).toEqual([String(8 * 1024 ** 3), "0", "4096", ""]);
	expect(limits.exitCode).toBe(3);
});

test.skipIf(!available)(
	"a script that runs its own file is stopped by the task limit, with every process gone, and not by the memory limit",
	() => {
		const dir = mkdtempSync(join(tmpdir(), "bounded-"));
		const script = join(dir, "again.sh");

		try {
			writeFileSync(script, `bash ${script}\n`);
			chmodSync(script, 0o755);
			const done = scoped(["bash", script], { BOUNDED_TASKS_MAX: "64", BOUNDED_MEMORY_MAX: "1G" });

			expect(done.exitCode).not.toBe(0);
			expect(done.stderr.toString()).toContain("fork: Resource temporarily unavailable");
			expect(Bun.spawnSync(["pgrep", "-f", script]).exitCode).toBe(1);
		} finally {
			rmSync(dir, { recursive: true });
		}
	},
	60_000,
);
