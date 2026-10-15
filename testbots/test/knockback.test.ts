import { afterEach, beforeEach, expect, test } from "bun:test";
import { horizontalDistance } from "../src/geometry.ts";
import { startLocalServer, type LocalServer } from "./local-server.ts";
import { joinAs, leaveAll, until } from "./support.ts";

let server: LocalServer;

beforeEach(async () => {
	server = await startLocalServer();
});

afterEach(async () => {
	await leaveAll();
	server.close();
});

// mineflayer#4167: unpatched, mineflayer divides the 1.21.9+ velocity by 8000 and the bot is not pushed at all.
test("an entity_velocity packet pushes the bot by the blocks-per-tick value it carries", async () => {
	const alpha = await joinAs(server, "tb_alpha");

	const velocityOnArrival = new Promise<{ x: number; y: number; z: number }>((resolve) =>
		alpha.bot._client.once("entity_velocity", () => resolve({ ...alpha.bot.entity.velocity })),
	);

	const start = alpha.bot.entity.position.clone();

	server.sendVelocity("tb_alpha", { x: 0.4, y: 0, z: 0.3 });

	const velocity = await velocityOnArrival;
	expect(velocity.x).toBeCloseTo(0.4, 2);
	expect(velocity.z).toBeCloseTo(0.3, 2);
	await until(() => horizontalDistance(alpha.bot.entity.position, start) > 0.3);
});
