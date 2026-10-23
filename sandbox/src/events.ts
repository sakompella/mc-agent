import { Type } from "typebox";
import { chatIntake, type ChatCursor } from "../../agent-ts/src/chat.ts";
import type { GamePortV2 } from "../../agent-ts/src/port.ts";
import type { EventBody, EventsBatch, GameEvent } from "../../mcsdk/src/events.ts";

export const EventsReadSchema = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 64 }),
	kind: Type.Literal("events.read"),
	cursor: Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })]),
	waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000 })),
}, { additionalProperties: false });

const CAPACITY = 1024;

const POLL_MS = 250;

/** One run's bounded journal. Bridge chat cursors never escape into the journal's sequence space. */
export class EventStream {
	private seq = 0;
	private held: GameEvent[] = [];
	private chat: ChatCursor | null = null;
	private screen: string | undefined;
	private hud: string | undefined;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;
	private readonly readers = new Set<() => void>();

	constructor(private readonly port: GamePortV2) {}

	append(body: EventBody): void {
		this.held.push({ ...body, seq: ++this.seq, time: new Date().toISOString() });

		if (this.held.length > CAPACITY) this.held.shift();

		for (const wake of this.readers) wake();
	}

	async start(): Promise<void> {
		await this.poll();
		this.schedule();
	}

	stop(): void {
		this.stopped = true;

		if (this.timer !== null) clearTimeout(this.timer);

		for (const wake of this.readers) wake();
	}

	private schedule(): void {
		if (this.stopped) return;
		this.timer = setTimeout(async () => {
			await this.poll();
			this.schedule();
		}, POLL_MS);
	}

	private async poll(): Promise<void> {
		const chat = await this.port.readChat(this.chat?.seq ?? 0);

		if (this.stopped) return;

		if (chat.isOk()) {
			const read = chat.value;
			// A new boot may have lower sequence numbers than the request's old cursor.
			const current = this.chat !== null && this.chat.boot !== read.boot ? await this.port.readChat(0) : chat;

			if (current.isOk()) {
				const intake = chatIntake(this.chat, current.value);

				if (intake.sync?.kind === "chat-gap") this.append({ kind: "chat.gap", lost: intake.sync.lost });

				for (const arrival of intake.arrivals) this.append({ kind: "chat", sender: arrival.sender, own: arrival.own, text: arrival.text });
				this.chat = { boot: current.value.boot, seq: current.value.newest };
			}
		}

		const snapshot = await this.port.readScreen();

		if (snapshot.isErr() || snapshot.value === null || this.stopped) return;
		const { screen, boot, screenId } = snapshot.value;
		const nextScreen = JSON.stringify({ boot, id: screenId, kind: screen.kind, title: screen.title });
		const nextHud = JSON.stringify(screen.hud);

		if (nextScreen !== this.screen) {
			this.screen = nextScreen;
			this.append({ kind: "screen.changed", screen: { kind: screen.kind, title: screen.title, id: screenId } });

			if (screen.kind === "death") this.append({ kind: "death" });
		}

		if (nextHud !== this.hud) {
			this.hud = nextHud;
			this.append({ kind: "hud.changed", hud: screen.hud });
		}
	}

	get cursor(): number {
		return this.seq;
	}

	async read(cursor: number | null, waitMs: number): Promise<EventsBatch> {
		if (cursor === null) return { cursor: this.seq, events: [] };

		if (cursor >= this.seq && waitMs > 0 && !this.stopped) await new Promise<void>((resolve) => {
			const wake = (): void => {
				clearTimeout(timer);
				this.readers.delete(wake);
				resolve();
			};

			const timer = setTimeout(wake, waitMs);

			this.readers.add(wake);
		});
		const oldest = this.held[0];
		const events = this.held.filter((event) => event.seq > cursor);

		if (oldest !== undefined && cursor < oldest.seq - 1) events.unshift({ kind: "gap", from: cursor + 1, to: oldest.seq - 1, seq: oldest.seq - 1, time: oldest.time });

		return { cursor: Math.max(cursor, this.seq), events };
	}
}
