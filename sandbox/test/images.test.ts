import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { systemClock } from "../../agent-ts/src/clock.ts";
import { GameSim, type SimOptions } from "../../agent-ts/src/sim/game-sim.ts";
import { World } from "../../agent-ts/src/sim/world.ts";
import { connect, type Mcsdk } from "../../mcsdk/src/client.ts";
import { type Broker, startBroker } from "../src/broker.ts";
import { Game } from "../src/game.ts";
import { isInside } from "../src/paths.ts";
import { openTraceFile, type TraceFile } from "../src/trace.ts";
import { workspaceImagePath } from "../src/workspace-image.ts";
import { ask, tempRun } from "./support.ts";

/** A 3x2 PNG ImageMagick wrote from known RGBA bytes, as 4-bit indexed colour with a transparent palette entry. */
const KNOWN_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACBAMAAABvWnspAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAASUExURQoUHv8AAAD/AAAA/////wAAADSp8AsAAAABdFJOU4CtXltGAAAAAWJLR0QEj2jZUQAAAAd0SU1FB+oKFxY4MaKfhsAAAAAldEVYdGRhdGU6Y3JlYXRlADIwMjYtMTAtMjNUMjI6NTY6NDYrMDA6MDD8H7UiAAAAJXRFWHRkYXRlOm1vZGlmeQAyMDI2LTEwLTIzVDIyOjU2OjQ2KzAwOjAwjUINngAAACh0RVh0ZGF0ZTp0aW1lc3RhbXAAMjAyNi0xMC0yM1QyMjo1Njo0OSswMDowMCwfXKgAAAAOSURBVAjXYxAyYHBlAAABqgCIU1PmSAAAAABJRU5ErkJggg==";

const KNOWN_RGBA = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 10, 20, 30, 128];

const chunk = (type: string, data: Uint8Array): Buffer => {
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const framed = Buffer.alloc(body.length + 8);

	framed.writeUInt32BE(data.length, 0);
	body.copy(framed, 4);
	framed.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);

	return framed;
};

/** An 8-bit RGB or RGBA PNG of `pixels`, row by row with filter type None, as the mod writes its frames. */
const encodePng = (width: number, height: number, channels: 3 | 4, pixels: Uint8Array): Buffer => {
	const header = Buffer.alloc(13);

	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, channels === 3 ? 2 : 6, 0, 0, 0], 8);
	const rows = Buffer.alloc((width * channels + 1) * height);

	for (let y = 0; y < height; y++) rows.set(pixels.subarray(y * width * channels, (y + 1) * width * channels), y * (width * channels + 1) + 1);

	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array())]);
};

const rgbaOf = (channels: 3 | 4, pixels: Uint8Array): number[] => (channels === 4 ? [...pixels] : [...pixels].flatMap((value, index) => (index % 3 === 2 ? [value, 255] : [value])));

describe("observe with pixels, against a simulator serving a chosen picture", () => {
	const options: SimOptions = { clock: systemClock, world: new World() };
	const run = tempRun("images-test-");
	let sim: GameSim;
	let broker: Broker;
	let trace: TraceFile;
	let sdk: Mcsdk;

	/** Serves `png` in every frame from now on, and resolves once an observation shows it. */
	const serve = async (png: Uint8Array | undefined): Promise<void> => {
		options.framePng = png;
		const expected = png === undefined ? null : Buffer.from(png).toString("base64");

		for (;;) {
			const seen = await sdk.core.observe();

			if (seen.ok && (expected === null ? !seen.value.png.startsWith("iVBORw0KGgo") : seen.value.png === expected)) return;
			await Bun.sleep(5);
		}
	};

	beforeAll(async () => {
		sim = new GameSim(options);
		void sim.start();
		const game = new Game(sim, systemClock);

		(await game.start()).unwrap();
		trace = openTraceFile(run.layout.trace, run.layout.workspace).unwrap();
		broker = (await startBroker({ run: "run-1", socketPath: run.layout.socket, runtimeSocketPath: run.layout.runtimeSocket, trace, game })).unwrap();
		const registered = await ask(run.layout.runtimeSocket, JSON.stringify({ id: "rt1", kind: "execution.register" }));

		// SAFETY: the runtime socket answers a register with the execution and its token.
		sdk = connect(run.layout.socket, (registered.result as { token: string }).token);
	});

	afterAll(async () => {
		await broker.stop();
		trace.close();
		sim.stop();
		run.remove();
	});

	test("the pixels of a known indexed PNG with a transparent entry are its RGBA, row by row from the top left", async () => {
		await serve(Buffer.from(KNOWN_PNG, "base64"));
		const observed = await sdk.core.observe({ pixels: true });

		if (!observed.ok) throw new Error("no observation");
		expect({ width: observed.value.pixels.width, height: observed.value.pixels.height, rgba: [...observed.value.pixels.rgba] }).toEqual({ width: 3, height: 2, rgba: KNOWN_RGBA });
		expect(observed.value.png).toBe(KNOWN_PNG);
	});

	test("property: the pixels of any small RGB or RGBA PNG are its bytes, with alpha 255 for RGB", async () => {
		await hegel.testAsync(async (tc) => {
			const width = tc.draw(gs.integers({ minValue: 1, maxValue: 9 }));
			const height = tc.draw(gs.integers({ minValue: 1, maxValue: 9 }));
			const channels = tc.draw(gs.sampledFrom<3 | 4>([3, 4]));
			const pixels = tc.draw(gs.binary({ minSize: width * height * channels, maxSize: width * height * channels }));

			await serve(encodePng(width, height, channels, pixels));
			const observed = await sdk.core.observe({ pixels: true });

			if (!observed.ok) throw new Error("no observation");
			expect({ width: observed.value.pixels.width, height: observed.value.pixels.height, rgba: [...observed.value.pixels.rgba] }).toEqual({ width, height, rgba: rgbaOf(channels, pixels) });
		}, { testCases: 40 });
	}, 60_000);

	test("an observation without pixels has none, and a frame that is not a PNG gives ClientGone only when pixels are asked for", async () => {
		await serve(undefined);
		const plain = await sdk.core.observe();

		expect(plain.ok && "pixels" in plain.value).toBe(false);
		expect(await sdk.core.observe({ pixels: true })).toEqual({ ok: false, error: { kind: "ClientGone", phase: "dispatch" } });
	});
});

test("property: a workspace image path never names anything outside the workspace, and /work/P names what P names", () => {
	hegel.test((tc) => {
		const segments = tc.draw(gs.arrays(gs.sampledFrom(["a", "b.png", "..", ".", "", "work", "\0"]), { maxSize: 6 }));
		const raw = (tc.draw(gs.booleans()) ? "/" : "") + segments.join("/");
		const parsed = workspaceImagePath(raw);

		if (parsed.isOk()) {
			expect(isInside("/ws", resolve("/ws", parsed.value)) && resolve("/ws", parsed.value) !== "/ws").toBe(true);
			expect(parsed.value.includes("\0")).toBe(false);
		}

		if (!raw.startsWith("/")) expect(workspaceImagePath(`/work/${raw}`)).toEqual(parsed);
		else if (!raw.startsWith("/work/")) expect(parsed.isErr()).toBe(true);
	}, { testCases: 300 });
});
