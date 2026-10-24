import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { HEIGHT_GRID_LABEL, renderHeightGrid } from "../../sandbox/src/bridge/height-grid.ts";
import { carefulText } from "../src/policy/careful.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { stateText } from "../../sandbox/src/models/decider.ts";
import { Harness } from "../src/sim/harness.ts";
import { pictures } from "./support.ts";

/** A body of `GET /height-grid` as mod/README.md shows it. */
const GRID = {
	turn: "grid turned 30° left of your view",
	rows: [
		["0", "0", "+1", ">=+2?", "?"],
		["0", "0", "0", "<=-1?", "?"],
		["0", "0", "-1..+1?", "?", "?"],
		["0", "-6", "-6", "?", "?"],
		["0", "0", "0", "0", "?"],
	],
};

/** A body of `GET /height-grid?frame=N&names=1` with a lava pool in the centre row, as mod/README.md shows it. */
const LAVA_GRID = {
	turn: "grid lined up with your view",
	rows: [
		["0", "0", "0", "0", "0"],
		["0", "0", "0", "0", "0"],
		["0", "0", null, null, "?"],
		["0", "0", "0", "0", "0"],
		["0", "0", "0", "0", "0"],
	],
	names: [
		["Grass Block", "Grass Block", "Grass Block", "Grass Block", "Grass Block"],
		["Grass Block", "Grass Block", "Grass Block", "Grass Block", "Grass Block"],
		["Grass Block", "Grass Block", "Lava", "Lava", null],
		["Grass Block", "Grass Block", "Grass Block", "Grass Block", "Grass Block"],
		["Grass Block", "Grass Block", "Grass Block", "Grass Block", "Grass Block"],
	],
};

/** Each row of [rows] repeated out to [width] cells. */
const across = (rows: readonly (readonly (string | null)[])[], width: number) => rows.map((row) => Array.from({ length: width }, (_, j) => row[j % row.length] ?? null));

const widened = (grid: typeof GRID, width: number) => ({ ...grid, rows: across(grid.rows, width) });

describe("the mod's height grid", () => {
	test("names default on only with the grid, and --no-grid-names turns them off", () => {
		for (const [args, heightGrid, gridNames] of [
			[[], false, false],
			[["--height-grid"], true, true],
			[["--height-grid", "--no-grid-names"], true, false],
			[["--no-grid-names"], false, false],
			[["--height-grid", "--grid-names"], true, true],
		] as const) {
			const run = Bun.spawnSync([process.execPath, "--preload", "./test/fixtures/episode-options.ts", "src/main.ts", "go", ...args], {
				cwd: join(import.meta.dir, ".."),
				env: { ...process.env, ANTHROPIC_BASE_URL: "http://model.test", ANTHROPIC_API_KEY: "test-key" },
				stderr: "pipe", stdout: "pipe",
			});

			expect(run.exitCode).toBe(0);
			expect(JSON.parse(run.stdout.toString().split("\n")[0]!)).toEqual({ heightGrid, gridNames, gridFrom: 1 });
		}
	});

	test("--grid-names without --height-grid stops at startup", () => {
		const run = Bun.spawnSync([process.execPath, "src/main.ts", "go", "--grid-names"], { cwd: join(import.meta.dir, ".."), stderr: "pipe", stdout: "pipe" });
		expect(run.exitCode).toBe(2);
		expect(run.stderr.toString()).toContain("--grid-names needs --height-grid");
	});

	test("--grid-ahead without --height-grid, or with anything but a whole number from 5 to 10, stops at startup", () => {
		const start = (...args: string[]) => Bun.spawnSync([process.execPath, "src/main.ts", "go", ...args], { cwd: join(import.meta.dir, ".."), stderr: "pipe", stdout: "pipe" });
		const withoutGrid = start("--grid-ahead", "8");
		expect(withoutGrid.exitCode).toBe(2);
		expect(withoutGrid.stderr.toString()).toContain("--grid-ahead needs --height-grid");

		for (const bad of ["4", "11", "05", "+6", "6.0", "six", ""]) {
			const run = start("--height-grid", "--grid-ahead", bad);
			expect(run.exitCode).toBe(2);
			expect(run.stderr.toString()).toContain("--grid-ahead must be an integer from 5 to 10");
		}
	});

	test("--grid-from accepts only 0 or 1 with the height grid and defaults to 1", () => {
		const start = (...args: string[]) => Bun.spawnSync([process.execPath, "--preload", "./test/fixtures/episode-options.ts", "src/main.ts", "go", ...args], {
			cwd: join(import.meta.dir, ".."), env: { ...process.env, ANTHROPIC_BASE_URL: "http://model.test", ANTHROPIC_API_KEY: "test-key" }, stderr: "pipe", stdout: "pipe",
		});

		for (const from of ["0", "1"]) {
			const run = start("--height-grid", "--grid-from", from, "--grid-ahead", "10");
			expect(run.exitCode).toBe(0);
			expect(JSON.parse(run.stdout.toString().split("\n")[0]!).gridFrom).toBe(Number(from));
			const missing = start("--grid-from", from);
			expect(missing.exitCode).toBe(2);
			expect(missing.stderr.toString()).toContain("--grid-from needs --height-grid");
		}

		for (const bad of ["-1", "2", "00", "+0", "0.0", "zero", ""]) {
			const run = start("--height-grid", `--grid-from=${bad}`);
			expect(run.exitCode).toBe(2);
			expect(run.stderr.toString()).toContain("--grid-from must be 0 or 1");
		}
	});

});

const open: Harness[] = [];

afterEach(async () => {
	for (const h of open.splice(0)) await h.finish().catch(() => undefined);
});

const userBlocks = (request: readonly Message[]) => request.flatMap((m) => (m.role === "user" && Array.isArray(m.content) ? [m.content] : []));

describe("a run with the height grid on", () => {
	test("the main model reads the grid right after each picture, and the movement controller in its state", async () => {
		const h = await Harness.create({ sim: { heightGrid: GRID } });
		open.push(h);
		await h.start();
		await h.run(30_000);
		const shown = `Height grid: ${renderHeightGrid(GRID)}`;
		const pictured = h.agent.requests.flatMap(userBlocks).filter((blocks) => blocks.some((b) => b.type === "image"));
		expect(pictured.length).toBeGreaterThan(0);

		for (const blocks of pictured) expect(blocks.at(-1)).toEqual({ type: "text", text: shown });
		expect(h.movement.packets.length).toBeGreaterThan(0);

		for (const packet of h.movement.packets) {
			expect(packet.heightGrid).toBe(renderHeightGrid(GRID));
			expect(controlContext(packet, new Uint8Array()).state.height_grid).toBe(renderHeightGrid(GRID));
			expect(stateText(controlContext(packet, new Uint8Array()).state)).toEndWith(shown);
		}
	});
});

describe("a run with the height grid and its names on", () => {
	test("the main model and the movement controller read the names, one text for all of them", async () => {
		const h = await Harness.create({ sim: { heightGrid: LAVA_GRID } });
		open.push(h);
		await h.start();
		await h.run(30_000);
		const rendered = renderHeightGrid(LAVA_GRID);
		const pictured = h.agent.requests.flatMap(userBlocks).filter((blocks) => blocks.some((b) => b.type === "image"));
		expect(pictured.length).toBeGreaterThan(0);

		for (const blocks of pictured) expect(blocks.at(-1)).toEqual({ type: "text", text: `Height grid: ${rendered}` });
		expect(h.movement.packets.length).toBeGreaterThan(0);

		for (const packet of h.movement.packets) {
			expect(packet.heightGrid).toBe(rendered);
			expect(carefulText(packet)).toContain(`Height grid:\n${rendered}`);
			expect(controlContext(packet, new Uint8Array()).state.height_grid).toBe(rendered);
		}
	});
});

describe("a run with the height grid reaching 10 blocks ahead", () => {
	const FAR = widened(GRID, 10);
	const OWN = { ...widened(GRID, 11), from: 0 as const };

	test.each([FAR, OWN])("the main model, careful movement and the Decider read the same text for %j", async (grid) => {
		const h = await Harness.create({ sim: { heightGrid: grid } });
		open.push(h);
		await h.start();
		await h.run(30_000);
		const rendered = renderHeightGrid(grid);
		expect(rendered.split("\n")[0]).toContain("10 blocks ahead");
		const pictured = h.agent.requests.flatMap(userBlocks).filter((blocks) => blocks.some((b) => b.type === "image"));
		expect(pictured.length).toBeGreaterThan(0);

		for (const blocks of pictured) expect(blocks.at(-1)).toEqual({ type: "text", text: `Height grid: ${rendered}` });
		expect(h.movement.packets.length).toBeGreaterThan(0);

		for (const packet of h.movement.packets) {
			expect(packet.heightGrid).toBe(rendered);
			expect(carefulText(packet)).toContain(`Height grid:\n${rendered}`);
			expect(controlContext(packet, new Uint8Array()).state.height_grid).toBe(rendered);
			expect(stateText(controlContext(packet, new Uint8Array()).state)).toEndWith(`Height grid: ${rendered}`);
		}
	});
});

describe("a long session with the height grid on", () => {
	const SMALL = { contextWindow: 12_000, softFraction: 0.5, reserveTokens: 1200, keepRecentTokens: 900, backgroundTokens: 0, minIntervalMs: 15_000, keepImages: 2 };

	const isGrid = (block: ReturnType<typeof userBlocks>[number][number] | undefined) => block?.type === "text" && block.text.startsWith(HEIGHT_GRID_LABEL);

	/** The grid blocks of a request, and how many of them come right after a picture. */
	const grids = (request: readonly Message[]) => {
		const blocks = userBlocks(request);

		return { all: blocks.flatMap((b) => b.filter(isGrid)).length, afterPicture: blocks.flatMap((b) => b.filter((block, i) => isGrid(block) && b[i - 1]?.type === "image")).length };
	};

	test("a grid leaves the conversation with its picture, so requests stay bounded", async () => {
		const h = await Harness.create({ compaction: SMALL, sim: { heightGrid: GRID } });
		open.push(h);
		await h.start();
		await h.run(20 * 60_000);
		const requests = h.agent.requests;
		expect(requests.length).toBeGreaterThan(100);

		for (const request of requests) {
			const { all, afterPicture } = grids(request);
			expect(all).toBe(afterPicture);
			expect(all).toBeLessThanOrEqual(pictures(request));
			expect(pictures(request)).toBeLessThanOrEqual(SMALL.keepImages);
		}

		const sizes = requests.map((request) => JSON.stringify(request).length);
		const half = Math.floor(sizes.length / 2);
		expect(Math.max(...sizes.slice(half))).toBeLessThanOrEqual(1.5 * Math.max(...sizes.slice(0, half)));
	}, 60_000);
});
