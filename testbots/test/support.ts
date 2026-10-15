import { parseBotName } from "../src/bot-name.ts";
import { joinServer, type TestBot } from "../src/test-bot.ts";
import type { LocalServer } from "./local-server.ts";

const joined: TestBot[] = [];

/** Joins the local server as `name`. Call `leaveAll` in afterEach so no bot outlives its test. */
export async function joinAs(server: LocalServer, name: string): Promise<TestBot> {
	const botName = parseBotName(name).unwrap();
	const bot = (await joinServer({ host: "127.0.0.1", port: server.port }, botName)).unwrap();
	joined.push(bot);

	return bot;
}

export async function leaveAll(): Promise<void> {
	await Promise.all(joined.splice(0).map((bot) => bot.leave()));
}

/** Polls until the condition holds, for state that mineflayer updates on its own ticks. */
export async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
		await Bun.sleep(20);
	}
}
