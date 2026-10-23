import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, type Stats } from "node:fs";
import { join, posix } from "node:path";
import { Result } from "better-result";
import type { ImageProblem } from "../../mcsdk/src/ai.ts";
import { WORKSPACE_MOUNT } from "./launcher.ts";
import { isInside } from "./paths.ts";

/** The largest image file an AI call or the main loop takes from the workspace. */
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

declare const brand: unique symbol;

/** A normalised path relative to the workspace that names nothing above it. Only `workspaceImagePath` makes one. */
export type WorkspaceImagePath = string & { readonly [brand]: "WorkspaceImagePath" };

/** A path as agent code wrote it, relative to `/work` or absolute below it, as a path relative to the workspace; `outside-workspace` for one that leaves it. */
export const workspaceImagePath = (raw: string): Result<WorkspaceImagePath, "outside-workspace"> => {
	const relative = raw.startsWith(`${WORKSPACE_MOUNT}/`) ? raw.slice(WORKSPACE_MOUNT.length + 1) : raw;
	const normal = posix.normalize(relative).replace(/\/+$/, "");

	if (relative.includes("\0") || posix.isAbsolute(relative) || normal === "" || normal === "." || normal === ".." || normal.startsWith("../")) return Result.err("outside-workspace");

	// SAFETY: `normal` is relative, normalised and does not climb out of the directory it is taken from.
	return Result.ok(normal as WorkspaceImagePath);
};

export type Image = { mimeType: "image/png" | "image/jpeg"; data: string };

/** What reading a workspace image gave: the image, its bytes in base64, or why it was refused. */
export type ImageRead = { ok: true; image: Image } | { ok: false; reason: ImageProblem };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

const mimeTypeOf = (head: Buffer): Image["mimeType"] | null => (head.subarray(0, 8).equals(PNG_SIGNATURE) ? "image/png" : head.subarray(0, 3).equals(JPEG_SIGNATURE) ? "image/jpeg" : null);

/**
 * Reads the PNG or JPEG file at `path` below `workspace`, refusing a symlink anywhere on the way, anything but a regular file, a file larger than `MAX_IMAGE_BYTES` and one that is not a PNG or JPEG, before reading it.
 * The runtime runs it as root of the containers' user namespace, which can read the host user's files too, so the file it opened must also lie below `workspace` by the kernel's own account of the descriptor; a directory swapped for a symlink after the checks fails that.
 */
export const readWorkspaceImage = (workspace: string, path: WorkspaceImagePath): ImageRead => {
	const refused = (reason: ImageProblem): ImageRead => ({ ok: false, reason });
	const parts = path.split("/");
	let at = workspace;
	let stat: Stats | undefined;

	try {
		for (const [index, part] of parts.entries()) {
			at = join(at, part);
			stat = lstatSync(at, { throwIfNoEntry: false });

			if (stat === undefined) return refused("missing");

			if (stat.isSymbolicLink()) return refused("symlink");

			if (index < parts.length - 1 && !stat.isDirectory()) return refused("missing");
		}

		if (stat === undefined || !stat.isFile()) return refused("not-a-file");

		if (stat.size > MAX_IMAGE_BYTES) return refused("too-large");
		const fd = openSync(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

		try {
			if (!fstatSync(fd).isFile() || !isInside(realpathSync(workspace), readlinkSync(`/proc/self/fd/${fd}`))) return refused("symlink");
			const head = Buffer.alloc(8);
			const mimeType = mimeTypeOf(head.subarray(0, readSync(fd, head, 0, head.length, 0)));

			if (mimeType === null) return refused("not-an-image");
			const bytes = Buffer.alloc(MAX_IMAGE_BYTES + 1);
			let length = 0;
			let read = -1;

			while (read !== 0 && length < bytes.length) {
				read = readSync(fd, bytes, length, bytes.length - length, length);
				length += read;
			}

			if (length > MAX_IMAGE_BYTES) return refused("too-large");

			return { ok: true, image: { mimeType, data: bytes.subarray(0, length).toString("base64") } };
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : null;

		return refused(code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "ELOOP" ? "symlink" : "unreadable");
	}
};

if (import.meta.main) {
	const [workspace = "", raw = ""] = process.argv.slice(2);
	const path = workspaceImagePath(raw);

	process.stdout.write(JSON.stringify(path.isOk() ? readWorkspaceImage(workspace, path.value) : { ok: false, reason: path.error }));
}
