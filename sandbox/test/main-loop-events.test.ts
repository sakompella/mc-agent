import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { BashRecord } from "../src/bash.ts";
import { connect } from "../../mcsdk/src/client.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { World } from "./sim/world.ts";
import { hostEnv, simRuntime, testerSays, untimed } from "./support.ts";
import { ABOUT, MODEL, NUDGE, RUN_STARTED, START, open, scriptedModel, textOf, until } from "./main-loop-support.ts";

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("chat from another player arrives labelled with its sender and a line from the server as a server message, neither as a user message", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive("alex", "hello there");
		await until(() => model.heard.length === 1);
		t.sim.chat.arrive(null, "The server restarts in 5 minutes");
		await until(() => model.heard.length === 2);
		await loop.stop();

		expect(model.heard).toEqual(["Chat from alex: hello there", "Server message: The server restarts in 5 minutes"]);
		await t.stop();
	}, 60_000);

	test("a hit, a whisper and a lost and regained connection arrive as plain lines; a whisper the player sent does not, and fire is told once within a few seconds", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);
		const { modEvents } = t.sim;

		const told = async (count: number): Promise<void> => until(() => model.heard.length === count);

		modEvents.happen({ kind: "hurt", cause: "melee", amount: 3, attacker: { kind: "zombie", blocks: 2, side: "left" } });
		await told(1);
		modEvents.happen({ kind: "hurt", cause: "fall", amount: 4 });
		await told(2);
		modEvents.happen({ kind: "hurt", cause: "melee", amount: 2 });
		await told(3);
		modEvents.happen({ kind: "hurt", cause: "fire", amount: 1 });
		modEvents.happen({ kind: "hurt", cause: "fire", amount: 1 });
		await told(4);
		modEvents.happen({ kind: "whisper", from: "lamo", to: "Alex", text: "on my way", own: true });
		modEvents.happen({ kind: "whisper", from: "Alex", to: "lamo", text: "meet at the tree", own: false });
		await told(5);
		modEvents.happen({ kind: "disconnected", reason: "Timed out", rejoining: true });
		await told(6);
		modEvents.happen({ kind: "reconnected", attempts: 2 });
		await told(7);
		await loop.stop();

		expect(model.heard).toEqual([
			"Hurt 3: zombie, 2 blocks left.",
			"Hurt 4: fall damage.",
			"Hurt 2: melee, attacker unknown.",
			"Hurt 1: fire.",
			"Whisper from Alex: meet at the tree",
			"Disconnected from the server: Timed out. The game client is trying to rejoin.",
			"Back on the server after 2 tries. The player is where the server put it.",
		]);
		await t.stop();
	}, 60_000);

	test("a program's note arrives labelled with the program that sent it", async () => {
		const t = await simRuntime({ about: ABOUT });
		const model = scriptedModel(() => []);
		const loop = await open(t, model);
		const program = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/code/watch-damage.ts" } }));

		(await program.core.notify("health 20 -> 14 at 12:00:00 UTC")).unwrap();
		await until(() => model.heard.length === 1);
		await loop.stop();

		expect(model.heard).toEqual(["Note from /work/code/watch-damage.ts: health 20 -> 14 at 12:00:00 UTC"]);
		await t.stop();
	}, 60_000);

	test("notes that wait during a tool call go in at the next boundary as one event, each line with its time and program", async () => {
		const t = await simRuntime({ about: ABOUT });
		const program = connect(t.runtime.layout.socket, () => ({ program: { path: "/work/code/watch.ts" } }));

		const model = scriptedModel((heard) => {
			if (heard !== "Chat from tester: go") return [];
			void (async () => {
				for (const text of ["one", "two", "three"]) (await program.core.notify(text)).unwrap();
			})();

			return [fauxToolCall("bash", { command: "sleep 2" })];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("go"));
		await until(() => model.heard.length === 2);
		await loop.stop();

		expect(model.heard[1]).toMatch(
			/^Notes from programs:\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: one\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: two\n\d{2}:\d{2}:\d{2} \/work\/code\/watch\.ts: three$/,
		);
		await t.stop();
	}, 60_000);

	test("a bash command's end, a server message and a death that come during one tool call all go in at the next boundary, each with the time it happened and the time played", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId, input: ["text", "image"] }] });
		const fresh: string[][] = [];

		const respond = (context: TranscriptContext): AssistantMessage => {
			faux.appendResponses([respond]);
			fresh.push(context.messages.slice(context.messages.findLastIndex((message) => message.role === "assistant") + 1).flatMap((message) => (message.role === "user" ? [textOf(message)] : [])));

			return fresh.length === 1
				? fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.2", async: true }), fauxToolCall("bash", { command: "sleep 4" })], { stopReason: "toolUse" })
				: fauxAssistantMessage(fauxText("ok"));
		};

		faux.setResponses([respond]);
		const models = createModels();

		models.setProvider(faux.provider);

		const loop = await openMainLoop({
			playedMs: () => 6_515_000,
			segmentPlayedMs: () => 0,
			leftMs: () => 0,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace),
			disabled: [],
		});

		const record = (): BashRecord | null => (existsSync(join(t.runtime.layout.bash, "1.json")) ? JSON.parse(readFileSync(join(t.runtime.layout.bash, "1.json"), "utf8")) : null);

		await loop.deliver(testerSays("go"));
		await until(() => (record()?.end ?? null) !== null);
		t.sim.chat.arrive(null, "The server restarts in 5 minutes");
		world.screen = "death";
		await until(() => fresh.length === 2, 15_000);
		await loop.stop();

		const [, next = []] = fresh;
		const stamp = /^\[\d{2}:\d{2}:\d{2} UTC, 1:48:3[0-5] elapsed\] /;

		expect(next.map(untimed)).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^bash 1 ended: ran 0\.\d s, exit code 0\./),
				"Server message: The server restarts in 5 minutes",
				expect.stringMatching(/^The player died\. The runtime pressed respawn\./),
			]),
		);
		expect(next).toHaveLength(3);
		expect(next.every((text) => stamp.test(text))).toBe(true);
		expect(next.find((text) => untimed(text).startsWith("bash 1 ended"))).toStartWith(`[${record()?.end?.at.slice(11, 19)} UTC, `);
		await t.stop();
	}, 60_000);

	test("with the state dump on, a bash result, a nudge and a death each end with the state the newest frame shows, and with nothing where the conversation was sent the same state last", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel((heard) => (heard === RUN_STARTED ? [fauxToolCall("bash", { command: "echo hi" }), fauxToolCall("bash", { command: "echo again" })] : []));

		const loop = await openMainLoop({
			playedMs: () => 0,
			segmentPlayedMs: () => 0,
			leftMs: () => 3_600_000,
			player: null,
			objective: "Make a crafting table.",
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: model.models,
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
			disabled: [],
			stateDump: true,
		});

		await loop.deliver(START);
		await until(() => model.heard.some((heard) => heard.startsWith(NUDGE)));
		world.hunger = 6;
		world.screen = "death";
		await until(() => model.heard.some((heard) => heard.startsWith("The player died.")));
		await loop.stop();

		const stated = /\n\nState \(\d+:\d\d:\d\d elapsed, \d+:\d\d:\d\d left\): screen (game|death); health \d+\/20[^]*$/;

		const [first, second] = model.results.filter(({ tool }) => tool === "bash");

		expect(first?.text).toMatch(new RegExp(`^exit code 0\\.[^]*hi\\n${stated.source}`));
		expect(second?.text).toMatch(/^exit code 0\.[^]*again\n$/);
		expect(second?.text).not.toContain("State");
		expect(model.heard.find((heard) => heard.startsWith(NUDGE))).not.toContain("State");
		// Nudges keep coming, so the one after the change has already told the new state, and the death message may then carry no state.

		expect(model.heard.some((heard) => heard.startsWith(NUDGE) && stated.test(heard))).toBe(true);
		expect(model.heard.find((heard) => heard.startsWith("The player died."))).not.toContain("unchanged");
		await t.stop();
	}, 60_000);

	test("a death arrives as one event, after the respawn press: the game's death line from chat, the press and the kept frame; the line is not chat as well", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive(null, "lamo was slain by Zombie");
		world.screen = "death";
		await until(() => model.heard.length === 1);
		await Bun.sleep(2500);
		await loop.stop();

		expect(model.heard).toEqual([expect.stringMatching(/^lamo was slain by Zombie\. The runtime pressed respawn\. The death screen is frame \S+\.$/)]);
		expect(world.taps).toEqual(["respawn"]);
		await t.stop();
	}, 60_000);

	test("a death with no death line in chat within 2 s says the player died; a line about the player with no death is chat", async () => {
		const world = new World([], { autoRespawnMs: null });
		const t = await simRuntime({ about: ABOUT }, world);
		const model = scriptedModel(() => []);
		const loop = await open(t, model);

		t.sim.chat.arrive(null, "lamo has made the advancement [Stone Age]");
		await until(() => model.heard.length === 1, 5000);
		world.screen = "death";
		await until(() => model.heard.length === 2, 5000);
		await loop.stop();

		expect(model.heard).toEqual(["Server message: lamo has made the advancement [Stone Age]", expect.stringMatching(/^lamo died\. The runtime pressed respawn\. The death screen is frame \S+\.$/)]);
		await t.stop();
	}, 60_000);
});
