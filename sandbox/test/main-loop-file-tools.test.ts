import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { imageFree } from "../src/frames.ts";
import { openMainLoop } from "../src/main-loop.ts";
import { World } from "./sim/world.ts";
import { hostEnv, readTrace, simRuntime, testerSays } from "./support.ts";
import { ABOUT, FRAME_PNG, MODEL, open, scriptedModel, until } from "./main-loop-support.ts";

describe("the main loop, with a scripted model, against the game simulator", () => {
	test("read shows a frame a program saved from an observation as an image, and a missing file is an error result", async () => {
		const t = await simRuntime({ about: ABOUT }, new World(), FRAME_PNG);

		t.write("save.ts", `import { mcsdk } from "mcsdk";\n\nconst seen = await mcsdk.core.observe();\n\nif (seen.isOk()) await Bun.write("frame.png", Buffer.from(seen.value.png ?? "", "base64"));\n`);

		const model = scriptedModel((heard) => {
			if (heard === "Chat from tester: look")
				return [fauxToolCall("bash", { command: `${process.execPath} run save.ts` }), fauxToolCall("read", { path: "frame.png" }), fauxToolCall("read", { path: "gone.png" })];

			return [];
		});

		const loop = await open(t, model);

		await loop.deliver(testerSays("look"));
		await until(() => model.results.filter((result) => result.tool === "read").length === 2);
		await loop.stop();

		const read = model.results.filter((result) => result.tool === "read");

		expect(read.map(({ isError, images }) => ({ isError, images: images.length }))).toEqual([
			{ isError: false, images: 1 },
			{ isError: true, images: 0 },
		]);
		expect(read[0]?.images).toEqual([{ mimeType: "image/png", data: Buffer.from(FRAME_PNG).toString("base64") }]);
		expect(
			readTrace(t.runtime.layout.trace)
				.filter((line) => line.kind === "tool-call" && line.name === "read")
				.map((line) => line.status),
		).toEqual(["ok", "error"]);
		await t.stop();
	}, 60_000);

	test("with frames off, read refuses a file that is an image by its content, whatever its name, and still reads text; no request carries an image", async () => {
		const t = await simRuntime({ about: ABOUT, frames: false }, new World(), FRAME_PNG);

		writeFileSync(join(t.runtime.layout.workspace, "notes.txt"), FRAME_PNG);
		t.write("plan.txt", "find a tree");

		const model = scriptedModel((heard) => (heard === "Chat from tester: look" ? [fauxToolCall("read", { path: "notes.txt" }), fauxToolCall("read", { path: "plan.txt" })] : []));

		const loop = await openMainLoop({
			segmentPlayedMs: () => 0,
			playedMs: () => 0,
			leftMs: () => 0,
			runtime: t.runtime,
			storage: new MemoryStorage(),
			models: imageFree(model.models),
			model: MODEL,
			alias: "main",
			instructions: "You play.",
			player: null,
			objective: "Make a crafting table.",
			startEnv: () => hostEnv(t.runtime.layout.workspace, t.runtime.layout.socket),
			disabled: [],
			frames: false,
		});

		await loop.deliver(testerSays("look"));
		await until(() => model.results.filter((result) => result.tool === "read").length === 2);
		await loop.stop();

		expect(model.results.map(({ text, images, isError }) => ({ text, images: images.length, isError }))).toEqual([
			{ text: expect.stringMatching(/^FramesOff: notes\.txt is an image; this run has frames off/), images: 0, isError: true },
			{ text: "find a tree", images: 0, isError: false },
		]);
		expect(readTrace(t.runtime.layout.trace).filter((line) => line.name === "frames-off")).toMatchObject([{ status: "refused", attrs: { tool: "read", path: "notes.txt" } }]);
		await t.stop();
	}, 60_000);
	test("with a main model that takes no image input, read answers an image file with a short refusal and still reads text; frames stay on for agent code", async () => {
		const t = await simRuntime({ about: ABOUT }, new World(), FRAME_PNG);

		t.write("save.ts", `import { mcsdk } from "mcsdk";\n\nconst seen = await mcsdk.core.observe();\n\nif (seen.isOk()) await Bun.write("frame.png", Buffer.from(seen.value.png ?? "", "base64"));\n`);
		t.write("plan.txt", "find a tree");

		const model = scriptedModel(
			(heard) =>
				heard === "Chat from tester: look"
					? [fauxToolCall("bash", { command: `${process.execPath} run save.ts` }), fauxToolCall("read", { path: "frame.png" }), fauxToolCall("read", { path: "plan.txt" })]
					: [],
			["text"],
		);

		const loop = await open(t, model);

		await loop.deliver(testerSays("look"));
		await until(() => model.results.filter((result) => result.tool === "read").length === 2);
		await loop.stop();

		expect(model.results.filter((result) => result.tool === "read").map(({ text, images, isError }) => ({ text, images: images.length, isError }))).toEqual([
			{ text: expect.stringMatching(/^NoImageInput: frame\.png is an image; this run's model takes no image input/), images: 0, isError: true },
			{ text: "find a tree", images: 0, isError: false },
		]);
		expect(readTrace(t.runtime.layout.trace).filter((line) => line.name === "no-image-input")).toMatchObject([{ status: "refused", attrs: { tool: "read", path: "frame.png" } }]);
		await t.stop();
	}, 60_000);
});
