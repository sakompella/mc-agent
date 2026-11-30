import { angle, Clientbound, ClientboundPhases, f32, f64, Frames, framePacket, MC_VERSION, packet, PacketReader, PROTOCOL, Serverbound, varInt } from "./mc-wire.ts";
import { ConnectionHeader } from "./replay-cut.ts";
import { PlayerEquipment } from "./replay-fill.ts";

/** `minecraft:player` in the entity type registry of 1.21.11. */
const PLAYER_ENTITY_TYPE = 155;

/**
 * The serverbound play packets of the player's GUI use, by id, as minecraft-data 1.21.11 names them: container clicks, closes and buttons, the held slot,
 * the recipe book, creative slots and item picks. Player Action counts only when it drops items or swaps hands (`GUI_ACTIONS`).
 */
const GUI_PACKETS = new Map([
	[0x10, "enchant_item"],
	[0x11, "window_click"],
	[0x12, "close_window"],
	[0x23, "pick_item_from_block"],
	[0x24, "pick_item_from_entity"],
	[0x26, "craft_recipe_request"],
	[0x28, "block_dig"],
	[0x2d, "recipe_book"],
	[0x2e, "displayed_recipe"],
	[0x34, "held_item_slot"],
	[0x37, "set_creative_slot"],
]);

const PLAYER_ACTION = 0x28;

/** Player Action's statuses that drop the held stack or item (3, 4) or swap hands (6). */
const GUI_ACTIONS = new Set([3, 4, 6]);

/** The handshake's next state for a login, and for a login after a transfer. */
const LOGIN_INTENTS = new Set([2, 3]);

/** Where the recording player is, from its serverbound movement: the server never echoes it, so the proxy adds that player to the replay itself. */
interface Self {
	entityId: number;
	uuid: Buffer;
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	onGround: boolean;
	placed: boolean;
	spawned: boolean;
	/** The server's entity data for the player, held until the player is added. */
	pending: Array<Buffer>;
}

export interface Recording {
	readonly record: (time: number, packet: Buffer) => void;
	/** Called before a Respawn at `time` is recorded: where a long connection may start its next part. */
	readonly respawn: (time: number) => void;
	/** A serverbound packet of the player's GUI use (`GUI_PACKETS`) at `time`, under its minecraft-data name. */
	readonly click: (time: number, name: string, packet: Buffer) => void;
}

/**
 * Follows one connection's packets both ways and records the clientbound ones from the login phase on, as ReplayMod's format 14 has them: decompressed, Set Compression left out.
 * `begin` is called with the player's name at Login Start and receives the records. A connection that is a status ping or another protocol is only forwarded.
 */
export class Recorder {
	readonly phases = new ClientboundPhases();
	readonly header = new ConnectionHeader();
	private readonly toClient = new Frames();
	private readonly toServer = new Frames();
	private threshold = -1;
	private serverPhase: "handshake" | "login" | "configuration" | "play" = "handshake";
	private recording: Recording | undefined;
	private self: Self | undefined;
	private equipment = new PlayerEquipment();
	/** Why parsing stopped: a status request, another protocol or a packet that did not read. A login was being recorded when `serverName` is set. */
	stopped: string | undefined;
	player: string | undefined;
	serverName = "";
	records = 0;
	lastTime = 0;

	constructor(
		private readonly startedAt: number,
		private readonly begin: (player: string) => Recording,
	) {}

	clientbound(chunk: Buffer, now: number): void {
		this.follow(() => {
			for (const frame of this.toClient.push(chunk)) this.fromServer(framePacket(frame, this.threshold), now - this.startedAt);
		});
	}

	serverbound(chunk: Buffer, now: number): void {
		this.follow(() => {
			for (const frame of this.toServer.push(chunk)) this.fromClient(framePacket(frame, this.threshold), now - this.startedAt);
		});
	}

	/** Parsing stops at the first packet that does not read, and the connection is then only forwarded; what was recorded stays. */
	private follow(parse: () => void): void {
		if (this.stopped !== undefined) return;

		try {
			parse();
		} catch (error) {
			this.stopped = error instanceof Error ? error.message : String(error);
		}
	}

	private record(time: number, bytes: Buffer): void {
		this.lastTime = time;
		this.records += 1;
		this.recording?.record(time, bytes);
	}

	private fromServer(bytes: Buffer, time: number): void {
		const phased = this.phases.read(bytes);
		const { phase, id } = phased;

		if (phase === "login" && id === Clientbound.loginCompression) {
			const reader = new PacketReader(bytes);
			reader.varInt();
			this.threshold = reader.varInt();

			return;
		}

		this.header.add(phased, bytes);

		if (phase === "play" && id === Clientbound.respawn) this.recording?.respawn(time);

		if (phase === "play" && id === Clientbound.login) {
			this.equipment = new PlayerEquipment();
			this.self = { entityId: this.phases.entityId, uuid: this.phases.uuid, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, onGround: false, placed: false, spawned: false, pending: [] };
		} else if (phase === "play" && id === Clientbound.respawn && this.self !== undefined) {
			this.self.placed = false;
			this.self.spawned = false;
			this.equipment.unshown();
		} else if (phase === "play" && id === Clientbound.setEntityData && this.self !== undefined && !this.self.spawned) {
			const reader = new PacketReader(bytes);
			reader.varInt();

			if (reader.varInt() === this.self.entityId) this.self.pending.push(Buffer.from(bytes));
		}

		this.record(time, bytes);

		if (phase === "play") {
			this.equipment.clientbound(id, bytes);
			this.showEquipment(time);
		}
	}

	/** Records Set Equipment for the added player when what it holds or wears changed. */
	private showEquipment(time: number): void {
		const shown = this.self?.spawned === true ? this.equipment.equipment(this.self.entityId) : undefined;

		if (shown !== undefined) this.record(time, shown);
	}

	private fromClient(bytes: Buffer, time: number): void {
		const reader = new PacketReader(bytes);
		const id = reader.varInt();

		if (this.serverPhase === "handshake") {
			const protocol = reader.varInt();
			const host = reader.string();
			const port = reader.u16();
			const intent = reader.varInt();

			if (id !== Serverbound.intention || !LOGIN_INTENTS.has(intent)) throw new Error("not a login");

			this.serverName = `${host}:${port}`;

			if (protocol !== PROTOCOL) throw new Error(`protocol ${protocol}, not ${PROTOCOL} (${MC_VERSION})`);

			this.serverPhase = "login";
		} else if (this.serverPhase === "login") {
			if (id === Serverbound.loginStart) {
				this.player = reader.string();
				this.recording = this.begin(this.player);
			} else if (id === Serverbound.loginAcknowledged) {
				this.serverPhase = "configuration";
			}
		} else if (this.serverPhase === "configuration") {
			if (id === Serverbound.finishConfiguration) this.serverPhase = "play";
		} else if (id === Serverbound.configurationAcknowledged) {
			this.serverPhase = "configuration";
		} else if (this.phases.phase === "play") {
			this.click(id, bytes, time);
			this.equipment.serverbound(id, bytes);
			this.showEquipment(time);

			if (this.self !== undefined) this.move(this.self, id, reader, time);
		}
	}

	private click(id: number, bytes: Buffer, time: number): void {
		const name = GUI_PACKETS.get(id);

		if (name === undefined) return;

		if (id === PLAYER_ACTION) {
			const reader = new PacketReader(bytes);
			reader.varInt();

			if (!GUI_ACTIONS.has(reader.varInt())) return;
		}

		this.recording?.click(time, name, bytes);
	}

	/** Adds the player to the replay at its first position after a login or respawn, then moves it as it reports moving. */
	private move(self: Self, id: number, reader: PacketReader, time: number): void {
		if (id === Serverbound.swing) {
			if (self.spawned) this.record(time, packet(Clientbound.animate, varInt(self.entityId), Buffer.from([reader.varInt() === 0 ? 0 : 3])));

			return;
		}

		if (id === Serverbound.movePosition || id === Serverbound.movePositionRotation) {
			self.x = reader.f64();
			self.y = reader.f64();
			self.z = reader.f64();
			self.placed = true;
		}

		if (id === Serverbound.moveRotation || id === Serverbound.movePositionRotation) {
			self.yaw = reader.f32();
			self.pitch = reader.f32();
		}

		if (id !== Serverbound.movePosition && id !== Serverbound.movePositionRotation && id !== Serverbound.moveRotation) return;

		self.onGround = (reader.u8() & 1) === 1;

		if (!self.placed) return;

		const entity = varInt(self.entityId);

		if (!self.spawned) {
			self.spawned = true;
			this.record(
				time,
				packet(
					Clientbound.addEntity,
					entity,
					self.uuid,
					varInt(PLAYER_ENTITY_TYPE),
					f64(self.x),
					f64(self.y),
					f64(self.z),
					Buffer.from([0]),
					angle(self.pitch),
					angle(self.yaw),
					angle(self.yaw),
					varInt(0),
				),
			);

			for (const data of self.pending.splice(0)) this.record(time, data);

			this.showEquipment(time);
		} else {
			this.record(
				time,
				packet(Clientbound.entityPositionSync, entity, f64(self.x), f64(self.y), f64(self.z), f64(0), f64(0), f64(0), f32(self.yaw), f32(self.pitch), Buffer.from([self.onGround ? 1 : 0])),
			);
		}

		this.record(time, packet(Clientbound.rotateHead, entity, angle(self.yaw)));
	}
}
