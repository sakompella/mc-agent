import { afterEach, describe, expect, test } from "bun:test";
import { degrees, type MotorIntent } from "../../sandbox/src/bridge/domain.ts";
import { text } from "../../sandbox/src/bridge/ids.ts";
import type { HubFrame } from "../src/observation.ts";
import { COMPLETION_PICTURE_WAIT_MS } from "../src/runtime.ts";
import { Harness } from "../src/sim/harness.ts";
import { anthropicBody, captureMainRequests } from "./request-bodies.ts";
import { Rig } from "./support.ts";

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

/** A run whose mind only reads, so only the test's calls act. */
async function idleRun(lookAround: boolean): Promise<Harness> {
	const h = await Harness.create({ lookAround });
	open.push(h);
	h.agent.passive = true;
	await h.start();

	return h;
}

type Block = { type: string; text?: string; data?: string };

/** Everything put into the conversation after this call, as the main model is sent it. */
function captureInputs(h: Harness): Block[][] {
	const inputs: Block[][] = [];
	const submit = h.runtime.controller.root.submit.bind(h.runtime.controller.root);
	h.runtime.controller.root.submit = async (input, context) => {
		if (input.type === "input" && Array.isArray(input.content)) inputs.push(input.content);

		return submit(input, context);
	};

	return inputs;
}

/** The yaw of every look the bridge was sent, and a hook that runs when the n-th one arrives, before it is applied. */
function watchLooks(h: Harness, onLook: (n: number) => void = () => undefined): number[] {
	const yaws: number[] = [];
	const submit = h.sim.submit.bind(h.sim);
	h.sim.submit = (args) => {
		if (args.input.kind === "look") {
			yaws.push(args.input.yaw);
			onLook(yaws.length);
		}

		return submit(args);
	};

	return yaws;
}

const framesSeen = (h: Harness): HubFrame[] => {
	const frames: HubFrame[] = [];
	h.runtime.hub.subscribe((event) => event.kind === "frame" && frames.push(event.frame));

	return frames;
};

const pictureOf = (h: Harness, frame: HubFrame): string => Buffer.from(h.store.read(frame.observation.image).unwrap("image")).toString("base64");

const captureTime = (frame: HubFrame): number => frame.observation.receivedAt - frame.observation.captureAgeUpperMs;

/** The notice of a look-around: the one with more than one picture. */
const lookAroundNotice = (inputs: Block[][]): Block[] => {
	const found = inputs.filter((content) => content.filter((block) => block.type === "image").length > 1);
	expect(found).toHaveLength(1);

	return found[0] ?? [];
};

const appliedLooks = (h: Harness) => h.runtime.state.control.applied.filter((input) => input.kind === "look");

describe("look_around", () => {
	test("the mind has the tool only with the switch on", async () => {
		const toolNames = async (lookAround: boolean): Promise<string[]> => {
			const h = await Harness.create({ lookAround });
			open.push(h);
			h.agent.passive = true;
			const calls = captureMainRequests(h);
			await h.start();
			expect(calls.length).toBeGreaterThan(0);

			const names = await Promise.all(calls.map(async (call): Promise<string[]> => JSON.parse(await anthropicBody(call.context, call.options)).main.tools.map((tool: { name: string }) => tool.name)));

			return names.flat();
		};

		expect(await toolNames(true)).toContain("look_around");
		expect(await toolNames(false)).not.toContain("look_around");
	}, 30_000);

	test("one notice carries four pictures in order, each taken after its own turn and before the next, and the turns add up to a full circle", async () => {
		const h = await idleRun(true);
		const inputs = captureInputs(h);
		const frames = framesSeen(h);
		const yaws = watchLooks(h);
		expect((await h.drive(h.runtime.lookAround())).isOk()).toBe(true);
		expect((await h.drive(h.runtime.lookAround())).isErr()).toBe(true);
		await h.run(6000, 50);
		const content = lookAroundNotice(inputs);
		expect(inputs).toHaveLength(1);
		expect(content.slice(1).map((block) => block.type)).toEqual(["text", "image", "text", "image", "text", "image", "text", "image"]);
		expect(yaws).toEqual([90, 90, 90, 90]);
		expect(yaws.reduce((sum, yaw) => sum + yaw, 0) % 360).toBe(0);
		const receipts = appliedLooks(h);
		expect(receipts).toHaveLength(4);
		const shown = content.filter((block) => block.type === "image").map((block) => frames.find((frame) => pictureOf(h, frame) === block.data));

		shown.forEach((frame, turn) => {
			if (frame === undefined) throw new Error("each picture is a frame the run fetched");
			expect(captureTime(frame)).toBeGreaterThan(receipts[turn]?.at ?? Number.POSITIVE_INFINITY);

			if (turn < 3) expect(captureTime(frame)).toBeLessThan(receipts[turn + 1]?.at ?? Number.NEGATIVE_INFINITY);
		});

		expect(h.errors).toEqual([]);
	}, 30_000);

	test("a turn whose picture is not proven in time has a text-only slot, and the turns go on", async () => {
		const h = await idleRun(true);
		const inputs = captureInputs(h);
		const { hub } = h.runtime;
		const newest = hub.latest.bind(hub);

		// The pictures of the third turn arrive late: until then the newest picture is the one from before it.
		const yaws = watchLooks(h, (n) => {
			if (n !== 3) return;
			const before = newest();
			hub.latest = () => before;
			void h.clock.sleep(COMPLETION_PICTURE_WAIT_MS + 500).then(() => {
				hub.latest = newest;
			});
		});

		await h.drive(h.runtime.lookAround());
		await h.run(8000, 50);
		const content = lookAroundNotice(inputs);
		expect(content.slice(1).map((block) => block.type)).toEqual(["text", "image", "text", "image", "text", "text", "image"]);
		expect(yaws).toHaveLength(4);
		expect(h.errors).toEqual([]);
	}, 30_000);

	const turnRight: MotorIntent = { kind: "look", yaw: degrees(10), pitch: degrees(0), overMs: 0 };

	const interruptions: [string, (h: Harness) => Promise<void>][] = [
		["a stop", async (h) => void (await h.runtime.stopMovement())],
		["an instruction", async (h) => void (await h.runtime.setInstruction("walk ahead", 20, null))],
		["another direct action", async (h) => void (await h.runtime.direct(turnRight, "look"))],
	];

	for (const [name, interrupt] of interruptions) {
		test(`${name} ends it early, and the notice says how many turns were done`, async () => {
			const h = await idleRun(true);
			const inputs = captureInputs(h);
			const yaws = watchLooks(h);
			await h.drive(h.runtime.lookAround());

			for (let i = 0; i < 300 && appliedLooks(h).length < 2; i++) await h.run(10, 10);
			await h.drive(interrupt(h));
			await h.run(6000, 50);
			const content = lookAroundNotice(inputs);
			const views = content.slice(1).filter((block) => block.type === "text");
			expect(views).toHaveLength(2);
			expect(content[0]?.text).toContain("2 of 4");
			expect(yaws.filter((yaw) => yaw === 90)).toHaveLength(2);
		}, 30_000);
	}
});

describe("a quiet completion", () => {
	const quietLook = { intent: { kind: "look", yaw: degrees(90), pitch: degrees(0), overMs: 0 }, stopWhen: [], reason: text("look", 60), quietCompletion: true } as const;

	test("sends no notice when it ends normally, but an unknown outcome is still reported", () => {
		const rig = new Rig().boot();

		const noticesOf = (outcome: { kind: "expired" } | { kind: "application-unknown"; command: null }) => {
			rig.send({ kind: "direct", observation: rig.observation(), proposal: quietLook });
			const held = rig.state.control.pulse;

			if (held?.kind !== "proposed") throw new Error("the look should be proposed");

			return rig.send({ kind: "action", action: held.action.id, state: { kind: "terminal", id: held.action.id, action: held.action, outcome } }).effects.filter((effect) => effect.kind === "notify");
		};

		expect(noticesOf({ kind: "expired" })).toEqual([]);
		expect(noticesOf({ kind: "application-unknown", command: null })).toHaveLength(1);
	});
});
