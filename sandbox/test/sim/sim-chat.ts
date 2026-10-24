import type { ChatArrival, ChatRead } from "../../src/bridge/chat.ts";
import { type BootId, bootId, type ChatSendId, TEXT, text } from "../../src/bridge/ids.ts";

export type SimChatOptions = {
	/** The most arrivals the mod holds. */
	capacity?: number;
	/** The agent's own player name, the sender of its echoes. */
	self?: string;
	/** Makes this mod's boot ids differ from those of any other. */
	salt: string;
};

export type SentChat = { id: ChatSendId; text: string; boot: BootId };

/**
 * The mod's chat as `mod/README.md` describes it, in memory: arrivals numbered from 1 within a boot, a bounded buffer that a read never
 * empties, and sends that carry an id and happen once per id within a boot. A sent message comes back as the agent's own arrival.
 */
export class SimChat {
	boot: BootId;
	/** Every message the mod put into the game chat, in order, across boots. */
	readonly sent: SentChat[] = [];
	private bootNo = 1;
	private seq = 0;
	private held: ChatArrival[] = [];
	private readonly ids = new Set<ChatSendId>();
	private readonly capacity: number;
	private readonly self: string;

	constructor(private readonly options: SimChatOptions) {
		this.capacity = options.capacity ?? 256;
		this.self = options.self ?? "lamo";
		this.boot = this.nextBoot();
	}

	private nextBoot = (): BootId => bootId(`mod-${this.options.salt}-${this.bootNo}`);

	/** A message reaches the client. A null sender is a system message. */
	arrive(sender: string | null, body: string, own = false): ChatArrival {
		this.seq += 1;
		const arrival: ChatArrival = { boot: this.boot, seq: this.seq, sender: sender === null ? null : text(sender, TEXT.name), own, text: text(body, TEXT.message) };
		this.held.push(arrival);

		if (this.held.length > this.capacity) this.held.shift();

		return arrival;
	}

	read(after: number): ChatRead {
		return { boot: this.boot, oldest: this.held[0]?.seq ?? this.seq + 1, newest: this.seq, events: this.held.filter((a) => a.seq > after) };
	}

	/** Returns true when this boot already sent the id, which sends nothing. */
	send(id: ChatSendId, body: string): boolean {
		if (this.ids.has(id)) return true;
		this.ids.add(id);
		this.sent.push({ id, text: body, boot: this.boot });
		this.arrive(this.self, body, true);

		return false;
	}

	/** The game client restarts: a new boot, numbers from 1, no memory of the buffer or the ids. */
	reboot(): void {
		this.bootNo += 1;
		this.boot = this.nextBoot();
		this.seq = 0;
		this.held = [];
		this.ids.clear();
	}
}
