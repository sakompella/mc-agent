import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import minecraftData from "minecraft-data";
import { createServer, type ServerClient } from "minecraft-protocol";
import { Vec3 } from "vec3";
import PrismarineChunk from "prismarine-chunk";
import { MINECRAFT_VERSION } from "../src/version.ts";
import type { Point } from "../src/geometry.ts";

const data = minecraftData(MINECRAFT_VERSION);

const Chunk = PrismarineChunk(MINECRAFT_VERSION);

/** A stone floor, so mineflayer's physics (which waits for a loaded chunk) can run. Players spawn on top of it. */
export const FLOOR_TOP_Y = -60;

export const SPAWN: Point = { x: 8.5, y: FLOOR_TOP_Y, z: 8.5 };

const textTag = (value: string) => ({ type: "string", value });

export type LocalServer = {
	readonly port: number;
	/** Whether the server broadcasts a player's chat back to every player, itself included, as a real server does. On by default. */
	echoChat: boolean;
	/** Chat lines the server received, in order. */
	readonly chatReceived: { readonly player: string; readonly message: string }[];
	readonly leavers: string[];
	waitFor(condition: () => boolean, timeoutMs?: number): Promise<void>;
	player(name: string): ServerClient;
	sendSystemChat(text: string): void;
	sendPlayerChat(from: string, text: string): void;
	/** Sends an entity_velocity packet for a player's own entity. Components are blocks per tick (lpVec3). */
	sendVelocity(name: string, velocity: Point): void;
	close(): void;
};

function floorChunk() {
	const chunk = new Chunk({ minY: -64, worldHeight: 384, x: 0, z: 0 });

	if (!("setBlockType" in chunk)) throw new Error("expected a Java Edition chunk");

	for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setBlockType(new Vec3(x, FLOOR_TOP_Y - 1, z), data.blocksByName.stone!.id);

	return chunk;
}

function freePort(): number {
	const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const { port } = probe;
	probe.stop(true);

	return port;
}

/** A minecraft-protocol server on 127.0.0.1, offline mode, an ephemeral port. Every player joins above one stone chunk. */
export async function startLocalServer(): Promise<LocalServer> {
	const port = freePort();
	// minecraft-protocol's typings omit registryCodec, which servers newer than 1.20.2 need for the configuration phase.
	const options = { host: "127.0.0.1", port, "online-mode": false, version: MINECRAFT_VERSION, registryCodec: data.loginPacket.dimensionCodec, hideErrors: true };
	const server = createServer(options);
	const changes = new EventEmitter();
	const players = new Map<string, ServerClient>();
	const chatReceived: LocalServer["chatReceived"] = [];
	const leavers: string[] = [];
	const chunk = floorChunk();
	let chatIndex = 1;

	const broadcastPlayerChat = (from: string, text: string) => {
		const senderUuid = players.get(from)?.uuid ?? randomUUID();

		for (const client of players.values()) {
			client.write("player_chat", {
				globalIndex: chatIndex++,
				senderUuid,
				index: 0,
				signature: undefined,
				plainMessage: text,
				timestamp: BigInt(Date.now()),
				salt: 0n,
				previousMessages: [],
				unsignedChatContent: undefined,
				filterType: 0,
				type: { chatType: 0 },
				networkName: textTag(from),
				networkTargetName: undefined,
			});
		}
	};

	server.on("playerJoin", (client) => {
		players.set(client.username, client);
		client.on("end", () => {
			leavers.push(client.username);
			changes.emit("change");
		});
		client.on("chat_message", (packet: { message: string }) => {
			chatReceived.push({ player: client.username, message: packet.message });

			if (local.echoChat) broadcastPlayerChat(client.username, packet.message);
			changes.emit("change");
		});
		client.write("login", { ...data.loginPacket, entityId: client.id, enforceSecureChat: false, isHardcore: false, maxPlayers: 20, viewDistance: 2, simulationDistance: 2 });
		client.write("position", { teleportId: 0, x: SPAWN.x, y: SPAWN.y, z: SPAWN.z, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: 0 });
		client.write("map_chunk", {
			x: 0,
			z: 0,
			heightmaps: [],
			chunkData: chunk.dump(),
			blockEntities: [],
			skyLightMask: [],
			blockLightMask: [],
			emptySkyLightMask: [],
			emptyBlockLightMask: [],
			skyLight: [],
			blockLight: [],
		});
		client.write("update_health", { health: 20, food: 20, foodSaturation: 5 });
		changes.emit("change");
	});

	await new Promise<void>((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", reject);
	});

	const local: LocalServer = {
		port,
		echoChat: true,
		chatReceived,
		leavers,
		waitFor: (condition, timeoutMs = 10_000) =>
			new Promise((resolve, reject) => {
				const check = () => {
					if (!condition()) return;
					clearTimeout(timer);
					changes.off("change", check);
					resolve();
				};

				const timer = setTimeout(() => {
					changes.off("change", check);
					reject(new Error(`local server: condition not met within ${timeoutMs} ms`));
				}, timeoutMs);

				changes.on("change", check);
				check();
			}),
		player: (name) => {
			const client = players.get(name);

			if (client === undefined) throw new Error(`local server: ${name} has not joined`);

			return client;
		},
		sendSystemChat: (text) => {
			for (const client of players.values()) client.write("system_chat", { content: textTag(text), isActionBar: false });
		},
		sendPlayerChat: broadcastPlayerChat,
		sendVelocity: (name, velocity) => {
			const client = players.get(name);

			if (client === undefined) throw new Error(`local server: ${name} has not joined`);
			client.write("entity_velocity", { entityId: client.id, velocity });
		},
		close: () => server.close(),
	};

	return local;
}
