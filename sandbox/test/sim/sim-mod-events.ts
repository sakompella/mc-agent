import type { GameEventRead } from "../../src/bridge/game-events.ts";
import { type ModEvent } from "../../src/bridge/game-events.ts";
import { type BootId, bootId } from "../../src/bridge/ids.ts";

/** The mod's hurt, whisper and connection events as `mod/README.md` describes them, in memory: numbered from 1 within a boot, a bounded buffer that a read never empties. */
export class SimModEvents {
	boot: BootId;
	private bootNo = 1;
	private seq = 0;
	private held: { seq: number; event: ModEvent }[] = [];

	constructor(
		private readonly salt: string,
		private readonly capacity = 64,
	) {
		this.boot = this.nextBoot();
	}

	private nextBoot = (): BootId => bootId(`mod-${this.salt}-events-${this.bootNo}`);

	/** The client noticed `event`. */
	happen(event: ModEvent): void {
		this.seq += 1;
		this.held.push({ seq: this.seq, event });

		if (this.held.length > this.capacity) this.held.shift();
	}

	read(after: number): GameEventRead {
		return { boot: this.boot, oldest: this.held[0]?.seq ?? this.seq + 1, newest: this.seq, events: this.held.filter((row) => row.seq > after) };
	}

	reboot(): void {
		this.bootNo += 1;
		this.boot = this.nextBoot();
		this.seq = 0;
		this.held = [];
	}
}
