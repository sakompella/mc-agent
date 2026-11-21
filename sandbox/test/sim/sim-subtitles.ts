import { type BootId, bootId } from "../../src/bridge/ids.ts";
import type { SubtitleRead } from "../../src/bridge/subtitles.ts";
import type { SubtitleRow } from "../../../mcsdk/src/public.ts";

/**
 * The mod's caption changes as `mod/README.md` describes them, in memory: one change each time the drawn rows differ from the last frame's, numbered
 * from 1 within a boot, a bounded buffer that a read never empties.
 */
export class SimSubtitles {
	boot: BootId;
	private bootNo = 1;
	private seq = 0;
	private held: { seq: number; rows: readonly SubtitleRow[] }[] = [];
	private shown = "[]";

	constructor(
		private readonly salt: string,
		private readonly capacity = 64,
	) {
		this.boot = this.nextBoot();
	}

	private nextBoot = (): BootId => bootId(`mod-${this.salt}-captions-${this.bootNo}`);

	/** A frame draws `rows`. */
	draw(rows: readonly SubtitleRow[]): void {
		if (JSON.stringify(rows) === this.shown) return;
		this.shown = JSON.stringify(rows);
		this.seq += 1;
		this.held.push({ seq: this.seq, rows });

		if (this.held.length > this.capacity) this.held.shift();
	}

	read(after: number): SubtitleRead {
		return { boot: this.boot, oldest: this.held[0]?.seq ?? this.seq + 1, newest: this.seq, events: this.held.filter((change) => change.seq > after) };
	}

	reboot(): void {
		this.bootNo += 1;
		this.boot = this.nextBoot();
		this.seq = 0;
		this.held = [];
		this.shown = "[]";
	}
}
