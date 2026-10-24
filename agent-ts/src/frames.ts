import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Result, TaggedError } from "better-result";
import type { ImageRef } from "../../sandbox/src/bridge/domain.ts";
import { sha256Hex } from "./digest.ts";

/** A frame the store dropped, as its bound requires. */
export class FrameGone extends TaggedError("FrameGone")<{ sha256: string; message: string }> {}

export type FrameStats = { frames: number; pinned: number; bytes: number };

export type FrameStoreLimits = {
	/** Frames kept for evidence without being used by a call: the observer's recent past. */
	ring: number;
	/** Frames a call used or that surround an interruption. The oldest go first past this. */
	pinned: number;
	/** The most bytes of frames kept, pinned or not. */
	maxBytes: number;
};

export const DEFAULT_FRAME_LIMITS: FrameStoreLimits = { ring: 200, pinned: 600, maxBytes: 3 * 1024 ** 3 };

/**
 * Frames by content. A ref is the hash and the size, so a path never names a scene. The store is bounded: unpinned frames fall
 * out of a ring, pinned ones out of a larger one, and `maxBytes` caps the total. With `dir` the bytes live in files named by hash.
 */
export class FrameStore {
	private readonly memory = new Map<string, Uint8Array>();
	private readonly order: string[] = [];
	private readonly pins = new Set<string>();
	private pinOrder: string[] = [];
	private bytes = 0;
	private readonly sizes = new Map<string, number>();

	constructor(
		private readonly limits: FrameStoreLimits = DEFAULT_FRAME_LIMITS,
		private readonly dir: string | null = null,
	) {
		if (dir !== null) mkdirSync(dir, { recursive: true });
	}

	put(png: Uint8Array): ImageRef {
		const sha = sha256Hex(png);
		const ref: ImageRef = { sha256: sha, bytes: png.length };

		if (this.sizes.has(sha)) return ref;
		this.sizes.set(sha, png.length);
		this.bytes += png.length;
		this.order.push(sha);

		if (this.dir === null) this.memory.set(sha, png);
		else writeFileSync(join(this.dir, `${sha}.bin`), png);
		this.trim();

		return ref;
	}

	read(ref: ImageRef): Result<Uint8Array, FrameGone> {
		const held = this.memory.get(ref.sha256);

		if (held !== undefined) return Result.ok(held);

		if (this.dir !== null) {
			const file = join(this.dir, `${ref.sha256}.bin`);

			if (existsSync(file)) return Result.ok(new Uint8Array(readFileSync(file)));
		}

		return Result.err(new FrameGone({ sha256: ref.sha256, message: `frame ${ref.sha256.slice(0, 8)} is no longer kept` }));
	}

	has(ref: ImageRef): boolean {
		return this.sizes.has(ref.sha256);
	}

	pin(ref: ImageRef): void {
		if (!this.sizes.has(ref.sha256) || this.pins.has(ref.sha256)) return;
		this.pins.add(ref.sha256);
		this.pinOrder.push(ref.sha256);
		this.trim();
	}

	get stats(): FrameStats {
		return { frames: this.sizes.size, pinned: this.pins.size, bytes: this.bytes };
	}

	private drop(sha: string): void {
		this.bytes -= this.sizes.get(sha) ?? 0;
		this.sizes.delete(sha);
		this.memory.delete(sha);
		this.pins.delete(sha);

		if (this.dir !== null) rmSync(join(this.dir, `${sha}.bin`), { force: true });
	}

	private trim(): void {
		let unpinned = this.order.filter((s) => !this.pins.has(s));
		this.order.splice(0, this.order.length, ...this.order.filter((s) => this.sizes.has(s)));

		while (unpinned.length > this.limits.ring) this.drop(unpinned.shift()!);
		this.pinOrder = this.pinOrder.filter((s) => this.pins.has(s));

		while (this.pinOrder.length > this.limits.pinned) this.drop(this.pinOrder.shift()!);

		while (this.bytes > this.limits.maxBytes) {
			unpinned = this.order.filter((s) => this.sizes.has(s) && !this.pins.has(s));
			const victim = unpinned[0] ?? this.pinOrder[0];

			if (victim === undefined) break;
			this.drop(victim);
			this.pinOrder = this.pinOrder.filter((s) => s !== victim);
		}
	}
}
