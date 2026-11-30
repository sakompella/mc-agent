import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { posix } from "node:path";
import { Result } from "better-result";
import type { ImageProblem } from "../../mcsdk/src/public-ai.ts";
import { WORKSPACE_MOUNT } from "./launcher.ts";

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

/** Opens `name` in the directory open as `dirFd` without following a symlink there: the kernel resolves `/proc/self/fd/N` to that very directory, whatever has since replaced its path. */
const openBelow = (dirFd: number, name: string): number => openSync(`/proc/self/fd/${dirFd}/${name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

/**
 * Reads the PNG or JPEG file at `path` below `workspace`, refusing a symlink anywhere on the way, anything but a regular file, a file larger than `MAX_IMAGE_BYTES` and one that is not a PNG or JPEG, before reading it.
 * The runtime runs it as root of the containers' user namespace, which can read the host user's files too, so it opens each component in the descriptor of the directory before it and decides on what it opened, never on a path that agent code can change meanwhile.
 */
export const readWorkspaceImage = (workspace: string, path: WorkspaceImagePath): ImageRead => {
	const refused = (reason: ImageProblem): ImageRead => ({ ok: false, reason });
	const parts = path.split("/");
	let fd = openSync(workspace, constants.O_RDONLY | constants.O_DIRECTORY);

	try {
		for (const [index, part] of parts.entries()) {
			const next = openBelow(fd, part);

			closeSync(fd);
			fd = next;

			if (index < parts.length - 1 && !fstatSync(fd).isDirectory()) return refused("missing");
		}

		const stat = fstatSync(fd);

		if (!stat.isFile()) return refused("not-a-file");

		if (stat.size > MAX_IMAGE_BYTES) return refused("too-large");
		const bytes = Buffer.alloc(MAX_IMAGE_BYTES + 1);

		const fillTo = (from: number, end: number): number => {
			let length = from;
			let read = -1;

			while (read !== 0 && length < end) {
				read = readSync(fd, bytes, length, end - length, length);
				length += read;
			}

			return length;
		};

		const head = fillTo(0, PNG_SIGNATURE.length);
		const mimeType = mimeTypeOf(bytes.subarray(0, head));

		if (mimeType === null) return refused("not-an-image");
		const length = fillTo(head, bytes.length);

		if (length > MAX_IMAGE_BYTES) return refused("too-large");

		return { ok: true, image: { mimeType, data: bytes.subarray(0, length).toString("base64") } };
	} catch (error) {
		const code = error instanceof Error && "code" in error ? error.code : null;

		return refused(code === "ENOENT" || code === "ENOTDIR" ? "missing" : code === "ELOOP" ? "symlink" : "unreadable");
	} finally {
		closeSync(fd);
	}
};

if (import.meta.main) {
	const [workspace = "", raw = ""] = process.argv.slice(2);
	const path = workspaceImagePath(raw);

	process.stdout.write(JSON.stringify(path.isOk() ? readWorkspaceImage(workspace, path.value) : { ok: false, reason: path.error }));
}
