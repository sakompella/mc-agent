import type { Clock } from "../../src/bridge/clock.ts";

/** How long the mod computes a kind of read after a request for it (`mod/README.md`, "Height grid"). */
const LEASE_MS = 2000;

const FRAME_MS = 80;

const near = Array.from({ length: 3 }, () => ({ ground: "0" }));

const box = { left: 0.25, top: 0.25, right: 0.75, bottom: 0.75 };

/** A body of each read whose distance or height is `n`, which tells one frame's answer from the next one's. */
const BODY = {
	"/height-grid": (n: number) => ({
		turn: "grid lined up with your view",
		rows: Array.from({ length: 5 }, () => Array(5).fill(n === 0 ? "0" : `+${n}`)),
		near: { here: { ground: "0" }, forward: near, back: near, left: near, right: near },
	}),
	"/crosshair": (n: number) => ({ name: "stone", blocks: n, in_reach: false }),
	"/entities": (n: number) => ({ entities: [{ kind: "cow", box, blocks: n }] }),
	"/visible-surfaces": (n: number) => ({ surfaces: [{ name: "oak_log", box, cells: 6, turn: { yaw: 20, pitch: -5 }, blocks: n }] }),
	"/around": (n: number) => ({ blocks: [{ name: "iron_ore", blocks: n, turn: { yaw: 90, pitch: 0 } }], entities: [] }),
} as const;

export type ReadPath = keyof typeof BODY;

export const READ_PATHS = ["/height-grid", "/crosshair", "/entities", "/visible-surfaces", "/around"] as const satisfies readonly ReadPath[];

const isRead = (path: string): path is ReadPath => path in BODY;

/**
 * A client that captures a frame every 80 ms and computes a kind of read for it only while that kind was asked for in the last 2 s, as the mod does. Its time is
 * `clock`, which moves only by `sleep`, so what a call waited is how far the clock moved.
 */
export class LeasedMod {
	private t = 1_000_000;
	private startedAt = this.t;
	private captured = 0;
	private boot = "boot-1";
	private readonly wantedUntil = new Map<ReadPath, number>();
	private readonly computed = new Map<ReadPath, Set<number>>();
	/** Every request, in order: its path and the frame it names. */
	readonly asked: { path: string; frame: number }[] = [];
	/** The status one kind of read answers instead of its body, as a mod failing inside would. */
	readonly failing = new Map<ReadPath, number>();

	readonly clock: Clock = {
		now: () => this.t,
		sleep: async (ms) => {
			this.t += ms;
		},
	};

	/** Starts the client again: a new boot, frames numbered from 1 and no read asked for yet. */
	restart(): void {
		this.boot = "boot-2";
		this.startedAt = this.t;
		this.captured = 0;
		this.wantedUntil.clear();
		this.computed.clear();
	}

	/** How often each read was asked since `from`, an index of `asked`. */
	count(path: ReadPath, from = 0): number {
		return this.asked.slice(from).filter((request) => request.path === path).length;
	}

	get frame(): number {
		return 1 + Math.floor((this.t - this.startedAt) / FRAME_MS);
	}

	/** The number a read of `frame` carries. */
	static mark(frame: number): number {
		return frame % 10;
	}

	readonly fetch = async (input: string | URL | Request): Promise<Response> => {
		const url = new URL(input instanceof Request ? input.url : input);
		const frame = Number(url.searchParams.get("frame"));

		this.capture();
		this.asked.push({ path: url.pathname, frame });
		const answer = this.answer(url.pathname, frame);

		answer.headers.set("X-Control-Boot", this.boot);

		return answer;
	};

	/** Captures the frames up to now, each with the reads asked for in the 2 s before it. */
	private capture(): void {
		for (; this.captured < this.frame; this.captured++) {
			const id = this.captured + 1;
			const at = this.startedAt + this.captured * FRAME_MS;

			for (const path of READ_PATHS) {
				if (at > (this.wantedUntil.get(path) ?? Number.NEGATIVE_INFINITY)) continue;
				const frames = this.computed.get(path) ?? new Set();

				this.computed.set(path, frames.add(id));
			}
		}
	}

	private answer(path: string, frame: number): Response {
		if (path === "/control/status") return Response.json({ boot: this.boot, nowMs: this.t });

		if (path === "/screen") return Response.json({ screen_id: 1, screen: "world" });

		if (path === "/frame") {
			const captured = this.startedAt + (this.frame - 1) * FRAME_MS;

			return new Response("", {
				headers: { "X-Frame-Id": String(this.frame), "X-Age-Ms": String(this.t - captured), "X-Captured-At-Ms": String(captured), "X-Screen-Id": "1", "X-Frame-Width": "640", "X-Frame-Height": "360" },
			});
		}

		if (!isRead(path)) return new Response("", { status: 404 });
		const status = this.failing.get(path);

		if (status !== undefined) return new Response("", { status });
		this.wantedUntil.set(path, this.t + LEASE_MS);

		if (this.computed.get(path)?.has(frame) !== true) return new Response("", { status: 503 });

		return Response.json(BODY[path](LeasedMod.mark(frame)), { headers: { "X-Frame-Id": String(frame) } });
	}
}
