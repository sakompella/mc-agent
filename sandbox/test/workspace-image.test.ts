import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import * as fs from "node:fs";
import { join } from "node:path";
import { MAX_IMAGE_BYTES, readWorkspaceImage, workspaceImagePath } from "../src/workspace-image.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const scratch = () => fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "workspace-image-"));

const read = (workspace: string, path: string) => readWorkspaceImage(workspace, workspaceImagePath(path).unwrap());

/** Runs `change` once, right after the reader first looks up a path ending in `/${name}`, whether by lstat or by open. */
const onFirstLookup = (name: string, change: () => void) => {
	const lstat = fs.lstatSync;
	const open = fs.openSync;
	let done = false;

	const after = (path: fs.PathLike) => {
		if (done || !String(path).endsWith(`/${name}`)) return;

		done = true;
		change();
	};

	// SAFETY: the stand-in passes every argument to lstat and returns what lstat returned, so it has each of lstat's overloads.
	spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof lstat>) => {
		const stat = lstat(...args);

		after(args[0]);

		return stat;
	}) as typeof lstat);
	spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof open>) => {
		const fd = open(...args);

		after(args[0]);

		return fd;
	});
};

/** Counts the bytes the reader reads, running `change` before its first read. */
const countReads = (change: () => void = () => {}) => {
	const read = fs.readSync;
	const counted = { bytes: 0, reads: 0 };

	// SAFETY: the stand-in passes every argument to readSync and returns what it returned, so it has each of readSync's overloads.
	spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof read>) => {
		if (counted.reads++ === 0) change();

		const bytes = read(...args);

		counted.bytes += bytes;

		return bytes;
	}) as typeof read);

	return counted;
};

afterEach(() => mock.restore());

test("property: a directory on the way swapped for a symlink to a twin directory while the image is read never yields the twin's image", () => {
	hegel.test(
		(tc) => {
			const depth = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
			const swapped = tc.draw(gs.integers({ minValue: 0, maxValue: depth - 1 }));
			const workspace = scratch();
			const dirs = Array.from({ length: depth }, (_, index) => `d${index}`);
			const path = [...dirs, "image.png"].join("/");
			const twin = join(workspace, "twin");

			fs.mkdirSync(join(workspace, ...dirs), { recursive: true });
			fs.mkdirSync(join(twin, ...dirs.slice(swapped + 1)), { recursive: true });
			fs.writeFileSync(join(workspace, path), Buffer.concat([PNG, Buffer.from("real")]));
			fs.writeFileSync(join(twin, ...dirs.slice(swapped + 1), "image.png"), Buffer.concat([PNG, Buffer.from("twin")]));
			const victim = join(workspace, ...dirs.slice(0, swapped + 1));

			onFirstLookup(dirs[swapped] ?? "", () => {
				fs.rmSync(victim, { recursive: true });
				fs.symlinkSync(twin, victim);
			});
			const result = read(workspace, path);

			mock.restore();
			fs.rmSync(workspace, { recursive: true });
			expect(result.ok && Buffer.from(result.image.data, "base64").toString().endsWith("twin")).toBe(false);
		},
		{ testCases: 30 },
	);
});

test("a file that grows past the cap after it was looked up is refused without reading it", () => {
	const workspace = scratch();
	const file = join(workspace, "image.png");

	try {
		fs.writeFileSync(file, PNG);
		onFirstLookup("image.png", () => fs.writeFileSync(file, Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])));
		const counted = countReads();

		expect({ result: read(workspace, "image.png"), read: counted.bytes }).toEqual({ result: { ok: false, reason: "too-large" }, read: 0 });
	} finally {
		fs.rmSync(workspace, { recursive: true });
	}
});

test("a file that grows past the cap while it is read is refused after reading at most one byte over the cap", () => {
	const workspace = scratch();
	const file = join(workspace, "image.png");

	try {
		fs.writeFileSync(file, PNG);
		const counted = countReads(() => fs.appendFileSync(file, Buffer.alloc(2 * MAX_IMAGE_BYTES)));

		expect(read(workspace, "image.png")).toEqual({ ok: false, reason: "too-large" });
		expect(counted.bytes).toBeLessThanOrEqual(MAX_IMAGE_BYTES + 1);
	} finally {
		fs.rmSync(workspace, { recursive: true });
	}
});
