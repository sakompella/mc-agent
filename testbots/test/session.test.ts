import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseBotName } from "../src/bot-name.ts";
import { between, horizontalDistance } from "../src/geometry.ts";
import { joinServer } from "../src/test-bot.ts";
import { FLOOR_TOP_Y, SPAWN, startLocalServer, type LocalServer } from "./local-server.ts";
import { joinAs, leaveAll, until } from "./support.ts";

let server: LocalServer;

beforeEach(async () => {
	server = await startLocalServer();
});

afterEach(async () => {
	await leaveAll();
	server.close();
});

describe("join", () => {
	test("a bot reaches spawn on the floor and the server sees it", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		expect(() => server.player("tb_alpha")).not.toThrow();
		expect(alpha.bot.entity.position.y).toBeCloseTo(FLOOR_TOP_Y, 1);
		expect(alpha.bot.version).toBe("1.21.11");
	});

	test("a refused connection is a JoinFailed, not a thrown error", async () => {
		const refused = await joinServer({ host: "127.0.0.1", port: 1 }, parseBotName("tb_beta").unwrap(), 2_000);
		expect(refused.isErr()).toBe(true);
	});
});

describe("chat", () => {
	test("the server receives what the bot says", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		alpha.say("hello server");
		await server.waitFor(() => server.chatReceived.length > 0);
		expect(server.chatReceived).toEqual([{ player: "tb_alpha", message: "hello server" }]);
	});

	test("the bot receives a system message", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const heard = alpha.waitForChat((line) => line.text === "welcome", 2_000);
		server.sendSystemChat("welcome");
		expect((await heard).unwrap()).toEqual({ position: "system", text: "welcome" });
	});

	test("the bot receives another player's chat", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const heard = alpha.waitForChat((line) => line.text.includes("hi alpha"), 2_000);
		server.sendPlayerChat("owner_player", "hi alpha");
		expect((await heard).unwrap()).toEqual({ position: "chat", text: "<owner_player> hi alpha" });
	});

	test("waiting for chat ends with the kick reason when the server kicks the bot", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const heard = alpha.waitForChat(() => false, 4_000);
		server.player("tb_alpha").end("flying is not allowed");
		const result = await heard;
		expect(result.isErr()).toBe(true);
		expect(result.isErr() && result.error.message).toContain("flying is not allowed");
	});

	test("waiting for chat that never comes times out", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const heard = await alpha.waitForChat(() => false, 100);
		expect(heard.isErr()).toBe(true);
	});
});

describe("leave", () => {
	test("the server sees the connection end", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		await alpha.leave();
		await server.waitFor(() => server.leavers.includes("tb_alpha"));
	});
});

describe("movement", () => {
	test("walkTo arrives and then stands still", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const target = { x: SPAWN.x + 3, y: SPAWN.y, z: SPAWN.z };
		const arrived = await alpha.walkTo(target);
		expect(arrived.isOk()).toBe(true);
		expect(horizontalDistance(alpha.bot.entity.position, target)).toBeLessThan(0.6);
		expect(alpha.bot.controlState.forward).toBe(false);
		await Bun.sleep(600);
		const resting = alpha.bot.entity.position.clone();
		await Bun.sleep(500);
		expect(horizontalDistance(alpha.bot.entity.position, resting)).toBeLessThan(0.01);
	});

	test("walkTo gives up at its timeout", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const unreachable = { x: SPAWN.x + 500, y: SPAWN.y, z: SPAWN.z };
		const result = await alpha.walkTo(unreachable, { timeoutMs: 300 });
		expect(result.isErr()).toBe(true);
		expect(alpha.bot.controlState.forward).toBe(false);
	});

	test("blockPath stands on the point between a player and a target", async () => {
		const alpha = await joinAs(server, "tb_alpha");
		const path = { from: { x: 12.5, y: SPAWN.y, z: 3.5 }, to: { x: 12.5, y: SPAWN.y, z: 13.5 } };
		const stood = await alpha.blockPath(path);
		expect(stood.isOk()).toBe(true);
		expect(horizontalDistance(alpha.bot.entity.position, between(path.from, path.to))).toBeLessThan(0.6);
		await until(() => !alpha.bot.controlState.forward);
	});
});
