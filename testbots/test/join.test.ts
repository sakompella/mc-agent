import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseBotName } from "../src/bot-name.ts";
import { joinServer, type TestBot } from "../src/test-bot.ts";
import { startLocalServer, type LocalServer } from "./local-server.ts";

let server: LocalServer;
let alpha: TestBot | undefined;

const join = async (name: string) => {
	const parsed = parseBotName(name).unwrap();
	return (await joinServer({ host: "127.0.0.1", port: server.port }, parsed)).unwrap();
};

beforeEach(async () => {
	server = await startLocalServer();
});

afterEach(async () => {
	await alpha?.leave();
	alpha = undefined;
	server.close();
});

describe("a bot on a local protocol server", () => {
	test("joins and reaches spawn", async () => {
		alpha = await join("tb_alpha");
		expect(alpha.bot.entity.position.y).toBeCloseTo(-60, 1);
	});
});
