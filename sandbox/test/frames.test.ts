import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, createModels, fauxAssistantMessage, fauxProvider, fauxText, type Models } from "@earendil-works/pi-ai";
import { connect } from "../../mcsdk/src/client.ts";
import { createAi } from "../src/ai.ts";
import { systemClock } from "../src/bridge/clock.ts";
import { startBroker } from "../src/broker.ts";
import { ImageInRequest, imageFree } from "../src/frames.ts";
import { Game } from "../src/game.ts";
import { createImages } from "../src/images.ts";
import { openTraceFile } from "../src/trace.ts";
import { readWorkspaceImage } from "../src/workspace-image.ts";
import { GameSim } from "./sim/game-sim.ts";
import { World } from "./sim/world.ts";
import { rawExecution, readTrace, tempRun } from "./support.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3foAAAAASUVORK5CYII=", "base64");

test("with frames off, both broker sockets observe a frame's id and size and no image, refuse pixels however asked, and SDK AI calls naming an image are refused before any is resolved", async () => {
	const run = tempRun("frames-off-");
	const sim = new GameSim({ clock: systemClock, world: new World(), frameSize: { width: 1280, height: 720 } });

	void sim.start();
	const game = new Game(sim, systemClock, undefined, false);

	(await game.start()).unwrap();
	const trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
	const resolved: unknown[] = [];
	const files = createImages(async (path) => readWorkspaceImage(run.layout.workspace, path));

	const images = {
		...files,
		resolve: (ref: Parameters<typeof files.resolve>[0]) => {
			resolved.push(ref);

			return files.resolve(ref);
		},
	};

	const ai = createAi({ aliases: {}, models: createModels(), images, records: run.layout.records, fetchAs: () => fetch, frames: false });

	writeFileSync(join(run.layout.workspace, "crop.png"), PNG);

	const broker = (
		await startBroker({
			run: "run-1",
			socketPath: run.layout.socket,
			forkSocketPath: run.layout.forkSocket,
			runtimeSocketPath: run.layout.runtimeSocket,
			trace,
			game,
			ai,
			images,
			papercut: () => undefined,
		})
	).unwrap();

	try {
		for (const socket of [run.layout.socket, run.layout.forkSocket]) {
			const sdk = connect(socket);
			const seen = await sdk.core.observe();

			if (seen.isErr()) throw new Error(seen.error.kind);
			expect(seen.value).toMatchObject({ frame: expect.any(String), width: 1280, height: 720 });
			expect(seen.value).not.toHaveProperty("png");
			expect(seen.value).not.toHaveProperty("pixels");
			expect(await sdk.core.observe({ pixels: true })).toMatchObject({ status: "error", error: { kind: "BadArgument", field: "pixels" } });
			const raw = await rawExecution(socket);

			expect(await raw.send({ id: "raw", kind: "observe", pixels: true })).toMatchObject({ ok: false, error: { code: "frames-off", field: "/pixels" } });

			for (const image of [seen.value.frame, { path: "crop.png" }])
				expect(await sdk.ai.generate({ model: "any", prompt: "what is this", images: [image] })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
			expect(await sdk.ai.decide({ model: "any", prompt: "which", images: [{ path: "crop.png" }], choices: { a: "a", b: "b" } })).toMatchObject({ status: "error", error: { kind: "BadArgument" } });
		}

		expect(resolved).toEqual([]);
		expect(sim.pixelsAsked).not.toContain(true);
		expect(readTrace(run.layout.trace).filter((line) => line.status === "refused" && line.attrs.code === "frames-off")).toHaveLength(8);
	} finally {
		await broker.stop();
		trace.close();
		sim.stop();
		run.remove();
	}
});

test("frames-off models refuse a request that carries an image, streamed or completed, and pass a text-only one through", async () => {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux", input: ["text", "image"] }] });
	const models = createModels();

	models.setProvider(faux.provider);
	faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage(fauxText("ok"))));
	const checked: Models = imageFree(models);
	const model = models.getModel("faux", "faux");

	if (model === undefined) throw new Error("no faux model");
	const text: Context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }] };

	const image: Context = {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "hi" },
					{ type: "image", data: PNG.toString("base64"), mimeType: "image/png" },
				],
				timestamp: 0,
			},
		],
	};

	expect((await checked.completeSimple(model, text)).content).toEqual([{ type: "text", text: "ok" }]);
	await expect(checked.completeSimple(model, image)).rejects.toBeInstanceOf(ImageInRequest);
	await expect(checked.complete(model, image)).rejects.toBeInstanceOf(ImageInRequest);
	expect(() => checked.stream(model, image)).toThrow(ImageInRequest);
	expect(() => checked.streamSimple(model, image)).toThrow(ImageInRequest);
	expect(checked.getModel("faux", "faux")).toBe(model);
});
