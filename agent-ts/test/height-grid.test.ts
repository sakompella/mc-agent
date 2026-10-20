import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import fc from "fast-check";
import { join } from "node:path";
import { HEIGHT_GRID_LABEL, parseHeightGrid, renderHeightGrid } from "../src/height-grid.ts";
import { carefulText } from "../src/policy/careful.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { stateText } from "../src/policy/decider.ts";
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

/** A height in half blocks, as the mod writes it. */
const text = (halves: number): string => {
	const magnitude = `${Math.floor(Math.abs(halves) / 2)}${Math.abs(halves) % 2 === 1 ? ".5" : ""}`;

	return halves === 0 ? "0" : `${halves > 0 ? "+" : "-"}${magnitude}`;
};

const halves = fc.integer({ min: -600, max: 600 });

const level = halves.map(text);

const bounds = fc.tuple(halves, halves).filter(([a, b]) => a !== b).map(([a, b]) => `${text(Math.min(a, b))}..${text(Math.max(a, b))}?`);

const cell = fc.oneof(level, bounds, level.map((l) => `>=${l}?`), level.map((l) => `<=${l}?`), fc.constant("?"));

const turn = fc.oneof(fc.constant("grid lined up with your view"), fc.tuple(fc.constantFrom(15, 30, 45), fc.constantFrom("left", "right")).map(([deg, side]) => `grid turned ${deg}° ${side} of your view`));

const grids = fc.record({ turn, rows: fc.array(fc.array(cell, { minLength: 5, maxLength: 5 }), { minLength: 5, maxLength: 5 }) });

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

const DISPLAY_NAMES = ["Grass Block", "Lava", "Water", "Short Grass", "Oak Leaves", "Stone", "Oak Wall Sign", "Cobbled Deepslate-Wall"];

const TURNS = ["grid lined up with your view", "grid turned 15° left of your view", "grid turned 45° right of your view"];

/** A cell as the mod writes it, of any of its forms. */
const drawCell = (tc: hegel.TestCase): string => {
	const a = tc.draw(gs.integers({ minValue: -600, maxValue: 600 }));
	const b = tc.draw(gs.integers({ minValue: -600, maxValue: 600 }));

	switch (tc.draw(gs.integers({ minValue: 0, maxValue: 4 }))) {
		case 0:
			return text(a);
		case 1:
			return a === b ? text(a) : `${text(Math.min(a, b))}..${text(Math.max(a, b))}?`;
		case 2:
			return `>=${text(a)}?`;
		case 3:
			return `<=${text(a)}?`;
		default:
			return "?";
	}
};

/** Each row of [rows] repeated out to [width] cells. */
const across = (rows: readonly (readonly (string | null)[])[], width: number) => rows.map((row) => Array.from({ length: width }, (_, j) => row[j % row.length] ?? null));

const widened = (grid: typeof GRID, width: number) => ({ ...grid, rows: across(grid.rows, width) });

const widenedNamed = (grid: typeof LAVA_GRID, width: number) => ({ ...grid, rows: across(grid.rows, width), names: across(grid.names, width) });

/** A 5 by 5 table of values from [cells]. */
const table = <T>(cells: gs.Generator<T>) => gs.arrays(gs.arrays(cells, { minSize: 5, maxSize: 5 }), { minSize: 5, maxSize: 5 });

const withRow = (row: number, cells: string[]): typeof GRID => ({ ...GRID, rows: GRID.rows.map((r, i) => (i === row ? cells : r)) });

describe("the mod's height grid", () => {
	test("every grid the mod can write parses as it is, and renders as five rows far left first", () => {
		fc.assert(
			fc.property(grids, (grid) => {
				expect(parseHeightGrid(grid).unwrap("grid")).toEqual(grid);
				const lines = renderHeightGrid(grid).split("\n");
				expect(lines.slice(1)).toEqual(["far left", "left", "centre", "right", "far right"].map((name, i) => `${name}: ${grid.rows[i]?.join(" ")}`));
				expect(lines[0]).toContain(grid.turn);
			}),
		);
	});

	test("a cell that is not a height, a turn given as facing, a missing row or an extra key is refused", () => {
		for (const bad of ["lava", "1", "+01", "-0", "0?", ">=2?", "+1 wall", "", "+12345", "0.5", "+0.25", "+1.0", "-0.0", "+1..-1?", "+1..+1?", "-0.5..-1.5?"]) expect(parseHeightGrid(withRow(2, ["0", "0", bad, "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "grid turned 20° left of your view" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "facing north" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, rows: GRID.rows.slice(1) }).isErr()).toBe(true);
		expect(parseHeightGrid(withRow(0, ["0", "0", "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, x: 12 }).isErr()).toBe(true);
		expect(parseHeightGrid(null).isErr()).toBe(true);
	});

	test("with names on, a grid parses with its names and renders each cell as its height then its name, or its name alone where it has no height, with | between cells", () => {
		hegel.test((tc) => {
			const cells = tc.draw(table(gs.tuples(gs.sampledFrom(["0", "+0.5", "-6", "-2..+1.5?", ">=+2?", "<=-3.5?", "?"]), gs.optional(gs.sampledFrom(DISPLAY_NAMES)), gs.booleans())));
			const rows = cells.map((row) => row.map(([height, name, onlyName]) => (onlyName && name !== null ? null : height)));
			const names = cells.map((row) => row.map(([, name]) => name));
			const grid = { turn: tc.draw(gs.sampledFrom(TURNS)), rows, names };
			expect(parseHeightGrid(grid, true).unwrap("grid")).toEqual(grid);
			const [legend, ...lines] = renderHeightGrid(grid).split("\n");
			expect(legend).toContain("the name of what the rays met on top of that column, when they met a block or fluid");

			for (const [i, line] of lines.entries()) {
				const texts = line.slice(line.indexOf(": ") + 2).split(" | ");
				const first = texts.map((c) => c.split(" ")[0] ?? "");
				const hasHeight = first.map((word) => !/^[A-Za-z]/u.test(word));
				expect(hasHeight).toEqual((rows[i] ?? []).map((height) => height !== null));
				expect(texts.map((c, j) => (hasHeight[j] ? c.split(" ").slice(1).join(" ") : c) || null)).toEqual(names[i] ?? []);
			}
		});
	});

	test("the text a model reads with names on, for a row with lava", () => {
		expect(renderHeightGrid(LAVA_GRID)).toBe(
			[
				"ground height of each block column against your feet (0), in half blocks, 1 to 5 blocks ahead, grid lined up with your view; a trailing ? marks bounds, not an exact height. A cell is the height, then the name of what the rays met on top of that column, when they met a block or fluid; a name alone means they met that surface and no height is given; cells are separated by |.",
				"far left: 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block",
				"left: 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block",
				"centre: 0 Grass Block | 0 Grass Block | Lava | Lava | ?",
				"right: 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block",
				"far right: 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block | 0 Grass Block",
			].join("\n"),
		);
	});

	test("a names key is refused unless names were asked for, and then it is required, and only display names or null pass", () => {
		expect(parseHeightGrid(LAVA_GRID).isErr()).toBe(true);
		expect(parseHeightGrid(GRID, true).isErr()).toBe(true);
		expect(parseHeightGrid(LAVA_GRID, true).isOk()).toBe(true);
		const withName = (name: string | number) => ({ ...LAVA_GRID, names: LAVA_GRID.names.map((row, i) => (i === 2 ? row.map((n, j) => (j === 4 ? name : n)) : row)) });

		for (const bad of ["Stone 5", "stone5", "", "x".repeat(49), 5, "(1, 2)", "danger!", "Cobblestone, 3 away"]) expect(parseHeightGrid(withName(bad), true).isErr()).toBe(true);
		expect(parseHeightGrid({ ...LAVA_GRID, names: LAVA_GRID.names.slice(1) }, true).isErr()).toBe(true);
		expect(parseHeightGrid({ ...LAVA_GRID, names: LAVA_GRID.names.map((row) => row.slice(1)) }, true).isErr()).toBe(true);
		expect(parseHeightGrid({ ...LAVA_GRID, x: 1 }, true).isErr()).toBe(true);
	});

	test("a null height is allowed only with names on and only beside a name", () => {
		const cell = (row: number, at: number, height: string | null, name: string | null) => ({
			...LAVA_GRID,
			rows: LAVA_GRID.rows.map((r, i) => (i === row ? r.map((h, j) => (j === at ? height : h)) : r)),
			names: LAVA_GRID.names.map((r, i) => (i === row ? r.map((n, j) => (j === at ? name : n)) : r)),
		});

		expect(parseHeightGrid(cell(2, 2, null, "Lava"), true).isOk()).toBe(true);
		expect(parseHeightGrid(cell(2, 4, null, null), true).isErr()).toBe(true);
		expect(parseHeightGrid(cell(0, 0, null, null), true).isErr()).toBe(true);
		expect(parseHeightGrid(cell(2, 2, "0", "Lava"), true).isOk()).toBe(true);
		expect(parseHeightGrid({ ...GRID, rows: GRID.rows.map((row, i) => (i === 2 ? ["0", "0", null, "?", "?"] : row)) }).isErr()).toBe(true);
	});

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

	test("half blocks parse", () => {
		expect(parseHeightGrid(withRow(2, ["+0.5", "-1.5", "-0.5..+2.5?", ">=+0.5?", "<=-12.5?"])).isOk()).toBe(true);
	});

	test("a grid K cells ahead parses when K is no more than asked for, and its text says K blocks ahead", () => {
		hegel.test((tc) => {
			const width = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
			const grid = { turn: tc.draw(gs.sampledFrom(TURNS)), rows: Array.from({ length: 5 }, () => Array.from({ length: width }, () => drawCell(tc))) };

			for (const asked of [width, 10]) expect(parseHeightGrid(grid, false, asked).unwrap("grid")).toEqual(grid);
			expect(renderHeightGrid(grid).split("\n")[0]).toContain(`in half blocks, 1 to ${width} blocks ahead, ${grid.turn};`);
			expect(renderHeightGrid(grid).split("\n")).toHaveLength(6);

			if (width > 5) expect(parseHeightGrid(grid).isErr()).toBe(true);

			if (width > 5) expect(parseHeightGrid(grid, false, width - 1).isErr()).toBe(true);
		});
	});

	test("a body narrower than asked still parses, and the text says the width it has, not the number asked for", () => {
		const grid = parseHeightGrid(GRID, false, 8).unwrap("grid");
		expect(renderHeightGrid(grid).split("\n")[0]).toContain("1 to 5 blocks ahead");
		expect(renderHeightGrid(grid)).toBe(renderHeightGrid(GRID));
	});

	test("a grid with fewer than 5 or more than 10 cells ahead, or rows of different lengths, is refused whatever was asked", () => {
		for (const width of [0, 1, 4, 11, 12]) expect(parseHeightGrid(widened(GRID, width), false, 10).isErr()).toBe(true);
		const uneven = { ...GRID, rows: GRID.rows.map((row, i) => (i === 3 ? [...row, "0"] : row)) };
		expect(parseHeightGrid(uneven, false, 10).isErr()).toBe(true);
		expect(parseHeightGrid(widenedNamed(LAVA_GRID, 11), true, 10).isErr()).toBe(true);
	});

	test("with names on, a grid K cells ahead has names K cells ahead in every row, and its text has K cells in every row", () => {
		const wide = widenedNamed(LAVA_GRID, 8);
		expect(parseHeightGrid(wide, true, 8).unwrap("grid")).toEqual(wide);
		expect(parseHeightGrid(wide, true, 7).isErr()).toBe(true);
		expect(parseHeightGrid({ ...wide, names: LAVA_GRID.names }, true, 8).isErr()).toBe(true);
		expect(parseHeightGrid({ ...wide, names: wide.names.map((row, i) => (i === 0 ? row.slice(1) : row)) }, true, 8).isErr()).toBe(true);
		const [legend, ...lines] = renderHeightGrid(wide).split("\n");
		expect(legend).toContain("1 to 8 blocks ahead");

		for (const line of lines) expect(line.split(" | ")).toHaveLength(8);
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

	test("the default renderer is byte-identical to the pre-own-column renderer", () => {
		hegel.test((tc) => {
			const width = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
			const withNames = tc.draw(gs.booleans());
			const rows = Array.from({ length: 5 }, () => Array.from({ length: width }, () => drawCell(tc)));
			const names = rows.map((row) => row.map(() => tc.draw(gs.optional(gs.sampledFrom(DISPLAY_NAMES)))));
			const turn = tc.draw(gs.sampledFrom(TURNS));
			const grid = { turn, rows };

			const oldLegend = `ground height of each block column against your feet (0), in half blocks, 1 to ${width} blocks ahead, ${grid.turn}; a trailing ? marks bounds, not an exact height.${withNames ? " A cell is the height, then the name of what the rays met on top of that column, when they met a block or fluid; a name alone means they met that surface and no height is given; cells are separated by |." : ""}`;
			const oldRows = ["far left", "left", "centre", "right", "far right"].map((name, i) => `${name}: ${(rows[i] ?? []).map((cell, j) => withNames && names[i]?.[j] != null ? `${cell} ${names[i]?.[j]}` : cell).join(withNames ? " | " : " ")}`);
			expect(renderHeightGrid((withNames ? parseHeightGrid({ ...grid, names }, true, width, 1) : parseHeightGrid(grid, false, width, 1)).unwrap("default grid"))).toBe([oldLegend, ...oldRows].join("\n"));
		});
	});

	test("the own-column grid adds one cell without changing the remaining model text", () => {
		hegel.test((tc) => {
			const ahead = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
			const named = tc.draw(gs.booleans());
			const base = named ? widenedNamed(LAVA_GRID, ahead) : widened(GRID, ahead);

			const own = {
				...base, from: 0 as const,
				rows: base.rows.map((row) => [named ? null : "?", ...row]),
			};

			const body = named ? { ...own, names: widenedNamed(LAVA_GRID, ahead).names.map((row) => ["Water", ...row]) } : own;

			const parsed = parseHeightGrid(body, named, ahead, 0).unwrap("own grid");
			expect(parsed).toEqual(body);
			expect(parseHeightGrid(body, named, ahead).isErr()).toBe(true);
			expect(parseHeightGrid(base, named, ahead, 0).isErr()).toBe(true);
			const [legend, ...lines] = renderHeightGrid(parsed).split("\n");
			expect(legend).toContain(`0 to ${ahead} blocks ahead`);
			expect(legend).toContain("the centre row starts at your own column");
			const separator = named ? " | " : " ";
			expect(lines.map((line) => `${line.slice(0, line.indexOf(": ") + 2)}${line.slice(line.indexOf(": ") + 2).split(separator).slice(1).join(separator)}`)).toEqual(renderHeightGrid(base).split("\n").slice(1));
		});
	});

	test("own-column metadata, widths and fluid names remain strict", () => {
		const own = { ...LAVA_GRID, from: 0, rows: LAVA_GRID.rows.map((row) => [null, ...row]), names: LAVA_GRID.names.map((row) => ["Lava", ...row]) };
		expect(parseHeightGrid(own, true, 5, 0).isOk()).toBe(true);

		for (const bad of [1, -1, 2, "0", null]) expect(parseHeightGrid({ ...own, from: bad }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, rows: own.rows.map((row) => row.slice(1)) }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, names: own.names.map((row) => [null, ...row.slice(1)]) }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, x: 1 }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, from: 0, rows: across(GRID.rows, 12) }, false, 10, 0).isErr()).toBe(true);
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

	test("the text a model reads", () => {
		expect(renderHeightGrid(GRID)).toBe(
			[
				"ground height of each block column against your feet (0), in half blocks, 1 to 5 blocks ahead, grid turned 30° left of your view; a trailing ? marks bounds, not an exact height.",
				"far left: 0 0 +1 >=+2? ?",
				"left: 0 0 0 <=-1? ?",
				"centre: 0 0 -1..+1? ? ?",
				"right: 0 -6 -6 ? ?",
				"far right: 0 0 0 0 ?",
			].join("\n"),
		);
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
