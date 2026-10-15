import { Result, TaggedError } from "better-result";
import mineflayer, { type Bot } from "mineflayer";
import PrismarineChat from "prismarine-chat";
import { Vec3 } from "vec3";
import type { BotName } from "./bot-name.ts";
import { between, horizontalDistance, type Point } from "./geometry.ts";
import { MINECRAFT_VERSION } from "./version.ts";

export type Server = { readonly host: string; readonly port: number };

const CHAT_POSITIONS = ["chat", "system", "game_info"] as const;

export type ChatPosition = (typeof CHAT_POSITIONS)[number];

/** A line the bot received, as the game would show it. */
export type ChatLine = { readonly position: ChatPosition; readonly text: string };

export type BotEvent =
	| { readonly kind: "chat"; readonly line: ChatLine }
	| { readonly kind: "kicked"; readonly reason: string }
	| { readonly kind: "error"; readonly message: string }
	| { readonly kind: "ended"; readonly reason: string };

export class JoinFailed extends TaggedError("JoinFailed")<{ message: string }> {}

export class TimedOut extends TaggedError("TimedOut")<{ message: string }> {}

export class ConnectionLost extends TaggedError("ConnectionLost")<{ message: string }> {}

export type WalkOptions = { readonly within?: number; readonly timeoutMs?: number };

const DEFAULT_JOIN_TIMEOUT_MS = 30_000;

const DEFAULT_WALK_TIMEOUT_MS = 20_000;

const DEFAULT_ARRIVE_WITHIN = 0.3;

/** A scripted player. `walkTo` stands still on arrival. `blockPath` walks to the point between two others and stays there. `bot` is the raw mineflayer bot: tests may read any game state through it (ADR-0026). */
export type TestBot = {
	readonly name: BotName;
	readonly bot: Bot;
	say(text: string): void;
	onEvent(listener: (event: BotEvent) => void): () => void;
	waitForChat(matches: (line: ChatLine) => boolean, timeoutMs: number): Promise<Result<ChatLine, TimedOut | ConnectionLost>>;
	walkTo(target: Point, options?: WalkOptions): Promise<Result<void, TimedOut>>;
	standStill(): void;
	blockPath(path: { readonly from: Point; readonly to: Point }, options?: WalkOptions): Promise<Result<void, TimedOut>>;
	leave(): Promise<void>;
};

/** Joins as `name` and resolves once the bot has spawned. Never denies a resource pack: mineflayer's denyResourcePack sends a malformed reply. */
export function joinServer(server: Server, name: BotName, timeoutMs = DEFAULT_JOIN_TIMEOUT_MS): Promise<Result<TestBot, JoinFailed>> {
	const bot = mineflayer.createBot({ host: server.host, port: server.port, username: name, version: MINECRAFT_VERSION, auth: "offline", hideErrors: true });
	const listeners = new Set<(event: BotEvent) => void>();
	const ChatMessage = PrismarineChat(MINECRAFT_VERSION);
	const emit = (event: BotEvent) => listeners.forEach((listener) => listener(event));
	let hasEnded = false;

	const ended = new Promise<void>((resolve) =>
		bot.once("end", () => {
			hasEnded = true;
			resolve();
		}),
	);

	bot.on("messagestr", (text, position) => {
		const known = CHAT_POSITIONS.find((candidate) => candidate === position);

		if (known !== undefined) emit({ kind: "chat", line: { position: known, text } });
	});

	bot.on("kicked", (reason) => emit({ kind: "kicked", reason: ChatMessage.fromNotch(reason).toString() }));
	bot.on("error", (error) => emit({ kind: "error", message: error.message }));
	bot.on("end", (reason) => emit({ kind: "ended", reason }));

	return new Promise((resolve) => {
		const fail = (message: string) => {
			clearTimeout(timer);
			listeners.delete(failOnEvent);
			bot.end();
			resolve(Result.err(new JoinFailed({ message: `${name}: ${message}` })));
		};

		const timer = setTimeout(() => fail(`did not spawn within ${timeoutMs} ms`), timeoutMs);

		const failOnEvent = (event: BotEvent) => {
			if (event.kind === "kicked") fail(`kicked: ${event.reason}`);

			if (event.kind === "error") fail(event.message);

			if (event.kind === "ended") fail(`connection ended: ${event.reason}`);
		};

		listeners.add(failOnEvent);
		bot.once("spawn", () => {
			clearTimeout(timer);
			listeners.delete(failOnEvent);
			resolve(Result.ok(scripted(bot, name, listeners, { ended, hasEnded: () => hasEnded })));
		});
	});
}

type Connection = { readonly ended: Promise<void>; hasEnded(): boolean };

function scripted(bot: Bot, name: BotName, listeners: Set<(event: BotEvent) => void>, connection: Connection): TestBot {
	const onEvent = (listener: (event: BotEvent) => void) => {
		listeners.add(listener);

		return () => void listeners.delete(listener);
	};

	const waitForChat = (matches: (line: ChatLine) => boolean, timeoutMs: number) =>
		new Promise<Result<ChatLine, TimedOut | ConnectionLost>>((resolve) => {
			const settle = (result: Result<ChatLine, TimedOut | ConnectionLost>) => {
				clearTimeout(timer);
				stop();
				resolve(result);
			};

			const stop = onEvent((event) => {
				if (event.kind === "chat" && matches(event.line)) settle(Result.ok(event.line));

				if (event.kind === "kicked") settle(Result.err(new ConnectionLost({ message: `${name}: kicked: ${event.reason}` })));

				if (event.kind === "ended") settle(Result.err(new ConnectionLost({ message: `${name}: connection ended: ${event.reason}` })));
			});

			const timer = setTimeout(() => settle(Result.err(new TimedOut({ message: `${name}: no matching chat within ${timeoutMs} ms` }))), timeoutMs);
		});

	const standStill = () => bot.clearControlStates();

	const walkTo = (target: Point, { within = DEFAULT_ARRIVE_WITHIN, timeoutMs = DEFAULT_WALK_TIMEOUT_MS }: WalkOptions = {}) =>
		new Promise<Result<void, TimedOut>>((resolve) => {
			const finish = (result: Result<void, TimedOut>) => {
				clearTimeout(timer);
				bot.off("physicsTick", step);
				standStill();
				resolve(result);
			};

			const step = () => {
				if (horizontalDistance(bot.entity.position, target) <= within) return finish(Result.ok(undefined));
				void bot.lookAt(new Vec3(target.x, bot.entity.position.y, target.z), true);
				bot.setControlState("forward", true);
			};

			const timer = setTimeout(() => finish(Result.err(new TimedOut({ message: `${name}: did not reach ${target.x}, ${target.z} within ${timeoutMs} ms` }))), timeoutMs);
			bot.on("physicsTick", step);
		});

	const blockPath = (path: { readonly from: Point; readonly to: Point }, options?: WalkOptions) => walkTo(between(path.from, path.to), options);

	const leave = async () => {
		if (!connection.hasEnded()) bot.quit();
		await connection.ended;
	};

	return { name, bot, say: (text) => bot.chat(text), onEvent, waitForChat, walkTo, standStill, blockPath, leave };
}
