import type { Meshed, ToMesher } from "./mesher-protocol.ts";

export interface SectionPos {
	cx: number;
	sy: number;
	cz: number;
}

interface Slot {
	worker: Worker;
	job: number | null;
}

/**
 * Meshes sections on a few workers. Every worker holds a full copy of the world (broadcast), and takes one section at a time:
 * whenever one is free it gets the dirty section nearest the focus point, so what is around lamo is drawn first.
 */
export class MeshPool {
	private readonly slots: Slot[];
	private readonly dirty = new Map<number, SectionPos>();
	private focus = { x: 0, y: 0, z: 0 };

	constructor(
		size: number,
		blockStates: ArrayBuffer,
		private readonly onMeshed: (result: Meshed) => void,
	) {
		this.slots = Array.from({ length: size }, () => {
			const slot: Slot = { worker: new Worker(new URL("./mesher.worker.ts", import.meta.url), { type: "module" }), job: null };
			slot.worker.onmessage = ({ data }: MessageEvent<Meshed>) => {
				slot.job = null;
				this.onMeshed(data);
				this.schedule();
			};

			slot.worker.postMessage({ kind: "block-states", json: blockStates.slice(0) } satisfies ToMesher);

			return slot;
		});
	}

	get pending(): number {
		return this.dirty.size + this.slots.filter((s) => s.job !== null).length;
	}

	broadcast(message: ToMesher): void {
		for (const s of this.slots) s.worker.postMessage(message);
	}

	markDirty(key: number, pos: SectionPos): void {
		this.dirty.set(key, pos);
		this.schedule();
	}

	forget(key: number): void {
		this.dirty.delete(key);
	}

	forgetAll(): void {
		this.dirty.clear();
	}

	setFocus(x: number, y: number, z: number): void {
		this.focus = { x, y, z };
	}

	/** The nearest dirty section not being meshed now. One in flight waits, so an older result never lands after a newer one. */
	private nearestDirty(): [number, SectionPos] | null {
		const inFlight = new Set(this.slots.map((s) => s.job));
		let best: [number, SectionPos] | null = null;
		let bestDistance = Infinity;

		for (const entry of this.dirty) {
			const [key, p] = entry;

			if (inFlight.has(key)) continue;

			const d = (p.cx * 16 + 8 - this.focus.x) ** 2 + (p.sy * 16 + 8 - this.focus.y) ** 2 + (p.cz * 16 + 8 - this.focus.z) ** 2;

			if (d < bestDistance) {
				bestDistance = d;
				best = entry;
			}
		}

		return best;
	}

	private schedule(): void {
		for (const slot of this.slots) {
			if (slot.job !== null) continue;

			const next = this.nearestDirty();

			if (next === null) return;

			const [key, pos] = next;
			this.dirty.delete(key);
			slot.job = key;
			slot.worker.postMessage({ kind: "mesh", key, ...pos } satisfies ToMesher);
		}
	}
}
