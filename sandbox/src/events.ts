import { closeSync, constants, openSync, writeSync } from "node:fs";
import { Result } from "better-result";
import { Type } from "typebox";
import { type ChatCursor, chatIntake, type ChatRead } from "./bridge/chat.ts";
import type { GamePort, PortError } from "./bridge/port.ts";
import { gameEventIntake, type GameEventCursor } from "./bridge/game-events.ts";
import { type Hotbar, shownHotbar, shownHud } from "./bridge/screen.ts";
import { subtitleIntake, type SubtitleCursor } from "./bridge/subtitles.ts";
import { present } from "../../mcsdk/src/present.ts";
import type { SubtitleRow } from "../../mcsdk/src/public.ts";
import type { EventBody, EventsBatch, GameEvent } from "../../mcsdk/src/public-events.ts";

export const EventsReadSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 64 }),
		kind: Type.Literal("events.read"),
		cursor: Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })]),
		waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 5000 })),
	},
	{ additionalProperties: false },
);

const CAPACITY = 1024;

/** The longest the event log grows, in bytes; it takes no event past it. */
export const EVENT_LOG_BYTES = 16 * 1024 * 1024;

/** Where the journal's events are written as they come, and how it is closed. */
export type EventLog = { append: (event: GameEvent) => void; close: () => void };

/** The event log: every event of the journal as one JSON line, appended to a new file at `path`, mode 0644, through the descriptor it opened without following a symlink, until it holds `EVENT_LOG_BYTES`. */
export const openEventLog = (path: string): EventLog => {
	const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
	let bytes = 0;

	return {
		append: (event) => {
			const line = `${JSON.stringify(event)}\n`;

			bytes += Buffer.byteLength(line);

			if (bytes <= EVENT_LOG_BYTES) writeSync(fd, line);
		},
		close: () => closeSync(fd),
	};
};

const POLL_MS = 250;

/** The hotbar the last poll read, and its JSON to compare the next one with. */
type ShownHotbar = { json: string; value: Hotbar | null };

/** One run's bounded journal. Bridge chat cursors never escape into the journal's sequence space. */
export class EventStream {
	private seq = 0;
	private held: GameEvent[] = [];
	private chat: ChatCursor | null = null;
	private captions: SubtitleCursor | null = null;
	private modEvents: GameEventCursor | null = null;
	private rows: readonly SubtitleRow[] | null = null;
	private screen: string | undefined;
	private screenKind: string | undefined;
	private hud: string | undefined;
	private hotbar: ShownHotbar = { json: "null", value: null };
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;
	private readonly readers = new Set<() => void>();

	constructor(
		private readonly port: GamePort,
		private readonly journal?: (event: GameEvent) => void,
	) {}

	append(body: EventBody): void {
		const event: GameEvent = { ...body, seq: ++this.seq, time: new Date().toISOString() };

		this.held.push(event);
		this.journal?.(event);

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
		this.timer = setTimeout(() => {
			this.poll()
				.catch((error) => console.error(`events: a poll failed: ${String(error)}`))
				.finally(() => this.schedule());
		}, POLL_MS);
	}

	/** The caption rows the client drew at the last poll; null in a run without `subtitles` and before the first poll. */
	get subtitles(): readonly SubtitleRow[] | null {
		return this.rows;
	}

	/** Takes in the mod's caption changes as `subtitles.changed` events, and a gap as `subtitles.gap`. */
	private async pollSubtitles(): Promise<void> {
		const first = await this.port.readSubtitles(this.captions?.seq ?? 0);

		if (this.stopped || first.isErr() || first.value === null) return;
		// A new boot may have lower sequence numbers than the request's old cursor.
		const rebooted = this.captions !== null && this.captions.boot !== first.value.boot;
		const second = rebooted ? await this.port.readSubtitles(0) : first;

		if (this.stopped || second.isErr() || second.value === null) return;
		const intake = subtitleIntake(this.captions, second.value);

		if (intake.gap !== null) this.append(present({ kind: "subtitles.gap", lost: intake.gap.lost ?? undefined }));

		for (const change of intake.changes) this.append({ kind: "subtitles.changed", rows: [...change.rows] });
		this.rows = intake.changes.at(-1)?.rows ?? (rebooted ? [] : (this.rows ?? []));
		this.captions = { boot: second.value.boot, seq: second.value.newest };
	}

	/** Takes in the mod's hurt, whisper and connection events. */
	private async pollModEvents(): Promise<void> {
		const first = await this.port.readGameEvents(this.modEvents?.seq ?? 0);

		if (this.stopped || first.isErr()) return;
		// A new boot may have lower sequence numbers than the request's old cursor.
		const rebooted = this.modEvents !== null && this.modEvents.boot !== first.value.boot;
		const second = rebooted ? await this.port.readGameEvents(0) : first;

		if (this.stopped || second.isErr()) return;

		for (const row of gameEventIntake(this.modEvents, second.value)) this.append(row.event);
		this.modEvents = { boot: second.value.boot, seq: second.value.newest };
	}

	private async poll(): Promise<void> {
		const chat = await this.port.readChat(this.chat?.seq ?? 0);

		if (this.stopped) return;

		if (chat.isOk()) await this.takeChat(chat.value);

		await this.pollSubtitles();
		await this.pollModEvents();
		await this.pollScreen();
	}

	/** Takes in the chat lines of `read`, read again from the start when the client rebooted, and a gap as `chat.gap`. */
	private async takeChat(read: ChatRead): Promise<void> {
		// A new boot may have lower sequence numbers than the request's old cursor.
		const current: Result<ChatRead, PortError> = this.chat !== null && this.chat.boot !== read.boot ? await this.port.readChat(0) : Result.ok(read);

		if (this.stopped || current.isErr()) return;
		const intake = chatIntake(this.chat, current.value);

		if (intake.sync?.kind === "chat-gap") this.append(present({ kind: "chat.gap", lost: intake.sync.lost ?? undefined }));

		for (const arrival of intake.arrivals)
			this.append(arrival.sender === null ? { kind: "server", text: arrival.text } : { kind: "chat", sender: arrival.sender, own: arrival.own, text: arrival.text });
		this.chat = { boot: current.value.boot, seq: current.value.newest };
	}

	/** Takes in a change of the screen, the HUD or the hotbar as an event, and a death screen newly shown as `death`. */
	private async pollScreen(): Promise<void> {
		const snapshot = await this.port.readScreen();

		if (snapshot.isErr() || snapshot.value === null || this.stopped) return;
		const { screen, boot, screenId } = snapshot.value;
		const nextScreen = JSON.stringify({ boot, id: screenId, kind: screen.kind, title: screen.title });
		const nextHud = JSON.stringify(screen.hud);

		if (nextScreen !== this.screen) {
			this.screen = nextScreen;
			this.append({ kind: "screen.changed", screen: present({ kind: screen.kind, title: screen.title ?? undefined, id: screenId ?? undefined }) });

			if (screen.kind === "death" && this.screenKind !== "death") this.append({ kind: "death" });
			this.screenKind = screen.kind;
		}

		if (nextHud !== this.hud) {
			this.hud = nextHud;
			this.append(present({ kind: "hud.changed", hud: shownHud(screen.hud) }));
		}

		const nextHotbar = JSON.stringify(screen.hotbar);

		if (nextHotbar !== this.hotbar.json) {
			this.append(present({ kind: "hotbar.changed", from: shownHotbar(this.hotbar.value), to: shownHotbar(screen.hotbar) }));
			this.hotbar = { json: nextHotbar, value: screen.hotbar };
		}
	}

	get cursor(): number {
		return this.seq;
	}

	async read(cursor: number | null, waitMs: number): Promise<EventsBatch> {
		if (cursor === null) return { cursor: this.seq, events: [] };

		if (cursor >= this.seq && waitMs > 0 && !this.stopped)
			await new Promise<void>((resolve) => {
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
