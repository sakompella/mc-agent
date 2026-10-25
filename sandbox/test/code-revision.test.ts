import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeRevision } from "../src/manifest.ts";

const git = (repo: string, ...args: string[]): void => {
	const ran = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, stderr: "pipe" });

	if (!ran.success) throw new Error(`git ${args.join(" ")}: ${ran.stderr.toString()}`);
};

const repo = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "code-revision-"));
	git(dir, "init", "-q");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, ".gitignore"), "ignored.txt\n");
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "a");

	return dir;
};

describe("codeRevision", () => {
	test("a clean tree is its commit alone, and an ignored file does not count", () => {
		const dir = repo();
		writeFileSync(join(dir, "ignored.txt"), "anything");
		const code = codeRevision(dir);
		expect(code.commit).toMatch(/^[0-9a-f]{40}$/);
		expect([code.dirty, code.diffSha256, code.untrackedSha256]).toEqual([false, null, null]);
		rmSync(dir, { recursive: true });
	});

	test("untracked files are hashed by path and content, apart from the tracked diff", () => {
		const dir = repo();
		writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
		const first = codeRevision(dir);
		writeFileSync(join(dir, "b.ts"), "export const b = 2;\n");
		const second = codeRevision(dir);
		expect([first.dirty, first.diffSha256]).toEqual([false, null]);
		expect(first.untrackedSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(second.untrackedSha256).not.toBe(first.untrackedSha256);
		writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
		const tracked = codeRevision(dir);
		expect([tracked.dirty, tracked.untrackedSha256]).toEqual([true, second.untrackedSha256]);
		expect(tracked.diffSha256).toMatch(/^[0-9a-f]{64}$/);
		rmSync(dir, { recursive: true });
	});
});
