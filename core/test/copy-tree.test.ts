import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyTree } from "../src/copy-tree.ts";

let root = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "copy-tree-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const listed = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();

const fifo = (path: string): void => {
	expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
};

const listening = (path: string): Promise<Server> =>
	new Promise((resolve) => {
		const server = createServer();

		server.listen(path, () => resolve(server));
	});

test("folders and regular files are copied, with their bytes, as 0700 folders and 0600 files", () => {
	const from = join(root, "from");
	const to = join(root, "to");

	mkdirSync(join(from, "a", "b"), { recursive: true });
	mkdirSync(join(from, "empty"));
	writeFileSync(join(from, "top.txt"), "top");
	writeFileSync(join(from, "a", "b", "deep.bin"), new Uint8Array([0, 1, 255]));

	expect(copyTree(from, to)).toEqual([]);
	expect(listed(to)).toEqual(["a", "a/b", "a/b/deep.bin", "empty", "top.txt"]);
	expect(readFileSync(join(to, "top.txt"), "utf8")).toBe("top");
	expect(new Uint8Array(readFileSync(join(to, "a", "b", "deep.bin")))).toEqual(new Uint8Array([0, 1, 255]));
	expect(statSync(join(to, "a")).mode & 0o777).toBe(0o700);
	expect(statSync(join(to, "top.txt")).mode & 0o777).toBe(0o600);
});

test("symlinks, FIFOs and sockets are skipped and named, never followed or opened, and the source is left as it was", async () => {
	const from = join(root, "from");
	const to = join(root, "to");
	const outside = join(root, "outside");

	mkdirSync(join(from, "sub"), { recursive: true });
	mkdirSync(outside);
	writeFileSync(join(outside, "secret"), "host only");
	writeFileSync(join(from, "kept.txt"), "kept");
	symlinkSync(join(outside, "secret"), join(from, "file-link"));
	symlinkSync(outside, join(from, "sub", "dir-link"));
	symlinkSync(join(root, "nowhere"), join(from, "dangling"));
	fifo(join(from, "sub", "pipe"));
	const server = await listening(join(from, "socket"));

	try {
		expect(copyTree(from, to).sort()).toEqual(["dangling", "file-link", "socket", "sub/dir-link", "sub/pipe"]);
	} finally {
		server.close();
	}

	expect(listed(to)).toEqual(["kept.txt", "sub"]);
	expect(readlinkSync(join(from, "file-link"))).toBe(join(outside, "secret"));
	expect(lstatSync(join(from, "sub", "pipe")).isFIFO()).toBe(true);
	expect(readFileSync(join(outside, "secret"), "utf8")).toBe("host only");
});

test("a source that is no folder itself is skipped whole, and the target is not made", () => {
	const dir = join(root, "dir");
	const file = join(root, "file");
	const pipe = join(root, "pipe");

	mkdirSync(dir);
	writeFileSync(join(dir, "inside"), "x");
	writeFileSync(file, "x");
	fifo(pipe);
	symlinkSync(dir, join(root, "dir-link"));
	symlinkSync(file, join(root, "file-link"));

	for (const from of [join(root, "dir-link"), join(root, "file-link"), file, pipe]) {
		const to = join(root, "to");

		expect(copyTree(from, to)).toEqual(["."]);
		expect(existsSync(to)).toBe(false);
	}
});

test("a missing source or a target that exists already throws", () => {
	const from = join(root, "from");

	mkdirSync(from);
	mkdirSync(join(root, "taken"));
	expect(() => copyTree(join(root, "missing"), join(root, "to"))).toThrow();
	expect(() => copyTree(from, join(root, "taken"))).toThrow();
});
