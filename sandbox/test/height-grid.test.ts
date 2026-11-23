import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { JsonValue } from "@earendil-works/chord";
import type { NearCell } from "../../mcsdk/src/public.ts";
import { parseHeightGrid } from "../src/bridge/height-grid.ts";

/** The `near` of a body of `GET /height-grid?...&near=1`, as mod/README.md shows it: a pit 2 blocks ahead and water at the feet's left. */
/** A near cell that is both a `NearCell` and JSON. */
type NearBody = NearCell & Record<string, string>;

const cellOf = (ground: string, fluid?: string): NearBody => (fluid === undefined ? { ground } : { ground, fluid });

const NEAR = {
	here: cellOf("0"),
	forward: [cellOf("0"), cellOf("-7", "water"), cellOf("<=-8?")],
	back: [cellOf("0"), cellOf("0"), cellOf("+1")],
	left: [cellOf("-0.5", "lava"), cellOf("0"), cellOf("0")],
	right: [cellOf("+2"), cellOf("0"), cellOf("0")],
};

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
	near: NEAR,
};

/** A height in half blocks, as the mod writes it. */
const text = (halves: number): string => {
	const magnitude = `${Math.floor(Math.abs(halves) / 2)}${Math.abs(halves) % 2 === 1 ? ".5" : ""}`;

	return halves === 0 ? "0" : `${halves > 0 ? "+" : "-"}${magnitude}`;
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
		["grass_block", "grass_block", "grass_block", "grass_block", "grass_block"],
		["grass_block", "grass_block", "grass_block", "grass_block", "grass_block"],
		["grass_block", "grass_block", "lava", "lava", null],
		["grass_block", "grass_block", "grass_block", "grass_block", "grass_block"],
		["grass_block", "grass_block", "grass_block", "grass_block", "grass_block"],
	],
	near: NEAR,
};

const DISPLAY_NAMES = ["grass_block", "lava", "water", "short_grass", "oak_leaves", "stone", "oak_wall_sign", "cobbled_deepslate_wall"];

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
	test("every grid the mod can write parses as it is", () => {
		hegel.test((tc) => {
			const grid = { turn: tc.draw(gs.sampledFrom(TURNS)), rows: Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => drawCell(tc))), near: NEAR };
			expect(parseHeightGrid(grid).unwrap("grid")).toEqual(grid);
		});
	});

	test("a cell that is not a height, a turn given as facing, a missing row or an extra key is refused", () => {
		for (const bad of ["lava", "1", "+01", "-0", "0?", ">=2?", "+1 wall", "", "+12345", "0.5", "+0.25", "+1.0", "-0.0", "+1..-1?", "+1..+1?", "-0.5..-1.5?"])
			expect(parseHeightGrid(withRow(2, ["0", "0", bad, "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "grid turned 20° left of your view" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "facing north" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, rows: GRID.rows.slice(1) }).isErr()).toBe(true);
		expect(parseHeightGrid(withRow(0, ["0", "0", "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, x: 12 }).isErr()).toBe(true);
		expect(parseHeightGrid(null).isErr()).toBe(true);
	});

	test("with names on, a grid parses with its names, a name alone standing for a cell with no height", () => {
		hegel.test((tc) => {
			const cells = tc.draw(table(gs.tuples(gs.sampledFrom(["0", "+0.5", "-6", "-2..+1.5?", ">=+2?", "<=-3.5?", "?"]), gs.optional(gs.sampledFrom(DISPLAY_NAMES)), gs.booleans())));
			const rows = cells.map((row) => row.map(([height, name, onlyName]) => (onlyName && name !== null ? null : height)));
			const names = cells.map((row) => row.map(([, name]) => name));
			const grid = { turn: tc.draw(gs.sampledFrom(TURNS)), rows, names, near: NEAR };
			expect(parseHeightGrid(grid, true).unwrap("grid")).toEqual(grid);
		});
	});

	test("a names key is refused unless names were asked for, and then it is required, and only game ids or null pass", () => {
		expect(parseHeightGrid(LAVA_GRID).isErr()).toBe(true);
		expect(parseHeightGrid(GRID, true).isErr()).toBe(true);
		expect(parseHeightGrid(LAVA_GRID, true).isOk()).toBe(true);
		const withName = (name: string | number) => ({ ...LAVA_GRID, names: LAVA_GRID.names.map((row, i) => (i === 2 ? row.map((n, j) => (j === 4 ? name : n)) : row)) });

		for (const bad of ["Stone 5", "Stone", "stone 5", "", "x".repeat(49), 5, "(1, 2)", "danger!", "Cobblestone, 3 away"]) expect(parseHeightGrid(withName(bad), true).isErr()).toBe(true);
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

		expect(parseHeightGrid(cell(2, 2, null, "lava"), true).isOk()).toBe(true);
		expect(parseHeightGrid(cell(2, 4, null, null), true).isErr()).toBe(true);
		expect(parseHeightGrid(cell(0, 0, null, null), true).isErr()).toBe(true);
		expect(parseHeightGrid(cell(2, 2, "0", "lava"), true).isOk()).toBe(true);
		expect(parseHeightGrid({ ...GRID, rows: GRID.rows.map((row, i) => (i === 2 ? ["0", "0", null, "?", "?"] : row)) }).isErr()).toBe(true);
	});

	test("the near ground parses with every ground the mod writes, and with a fluid only when it is water or lava", () => {
		hegel.test((tc) => {
			const ground = () => tc.draw(gs.sampledFrom(["0", "+0.5", "+2", "-3.5", "-7", "<=-8?", "<=-123?"]));

			const cell = (): NearBody => {
				const fluid = tc.draw(gs.sampledFrom([null, "water", "lava"]));

				return fluid === null ? { ground: ground() } : { ground: ground(), fluid };
			};

			const way = () => Array.from({ length: 3 }, cell);
			const near = { here: cell(), forward: way(), back: way(), left: way(), right: way() };
			const grid = { ...GRID, near };
			expect(parseHeightGrid(grid).unwrap("grid")).toEqual(grid);
		});
	});

	test("the near ground is required, and a bad ground or fluid, a way of another length, a missing way or an extra key is refused", () => {
		const { near: _near, ...bare } = GRID;
		const way = (cells: JsonValue[]) => ({ ...GRID, near: { ...NEAR, forward: cells } });

		expect(parseHeightGrid(bare).isErr()).toBe(true);
		const { forward: _forward, ...noForward } = NEAR;

		expect(parseHeightGrid({ ...GRID, near: noForward }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, near: { ...NEAR, up: NEAR.back } }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, near: { ...NEAR, here: { ground: "0", x: 1 } } }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, near: { ...NEAR, here: {} } }).isErr()).toBe(true);
		expect(parseHeightGrid(way(NEAR.forward.slice(1))).isErr()).toBe(true);
		expect(parseHeightGrid(way([...NEAR.forward, { ground: "0" }])).isErr()).toBe(true);

		for (const ground of ["63", "-0", "<=-0?", "<=-8", "?", ">=+2?", "-2..+1?", "0 water", ""]) expect(parseHeightGrid(way([{ ground }, ...NEAR.forward.slice(1)])).isErr()).toBe(true);

		for (const fluid of ["stone", "Water", "", null, 1, "water lava"]) expect(parseHeightGrid(way([{ ground: "0", fluid }, ...NEAR.forward.slice(1)])).isErr()).toBe(true);
	});

	test("half blocks parse", () => {
		expect(parseHeightGrid(withRow(2, ["+0.5", "-1.5", "-0.5..+2.5?", ">=+0.5?", "<=-12.5?"])).isOk()).toBe(true);
	});

	test("a grid K cells ahead parses when K is no more than asked for", () => {
		hegel.test((tc) => {
			const width = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
			const grid = { turn: tc.draw(gs.sampledFrom(TURNS)), rows: Array.from({ length: 5 }, () => Array.from({ length: width }, () => drawCell(tc))), near: NEAR };

			for (const asked of [width, 10]) expect(parseHeightGrid(grid, false, asked).unwrap("grid")).toEqual(grid);

			if (width > 5) expect(parseHeightGrid(grid).isErr()).toBe(true);

			if (width > 5) expect(parseHeightGrid(grid, false, width - 1).isErr()).toBe(true);
		});
	});

	test("a body narrower than asked still parses as it is", () => {
		expect(parseHeightGrid(GRID, false, 8).unwrap("grid")).toEqual(GRID);
	});

	test("a grid with fewer than 5 or more than 10 cells ahead, or rows of different lengths, is refused whatever was asked", () => {
		for (const width of [0, 1, 4, 11, 12]) expect(parseHeightGrid(widened(GRID, width), false, 10).isErr()).toBe(true);
		const uneven = { ...GRID, rows: GRID.rows.map((row, i) => (i === 3 ? [...row, "0"] : row)) };
		expect(parseHeightGrid(uneven, false, 10).isErr()).toBe(true);
		expect(parseHeightGrid(widenedNamed(LAVA_GRID, 11), true, 10).isErr()).toBe(true);
	});

	test("with names on, a grid K cells ahead has names K cells ahead in every row", () => {
		const wide = widenedNamed(LAVA_GRID, 8);
		expect(parseHeightGrid(wide, true, 8).unwrap("grid")).toEqual(wide);
		expect(parseHeightGrid(wide, true, 7).isErr()).toBe(true);
		expect(parseHeightGrid({ ...wide, names: LAVA_GRID.names }, true, 8).isErr()).toBe(true);
		expect(parseHeightGrid({ ...wide, names: wide.names.map((row, i) => (i === 0 ? row.slice(1) : row)) }, true, 8).isErr()).toBe(true);
	});

	test("an own-column grid, one cell wider, parses only when the own column was asked for", () => {
		hegel.test((tc) => {
			const ahead = tc.draw(gs.integers({ minValue: 5, maxValue: 10 }));
			const named = tc.draw(gs.booleans());
			const base = named ? widenedNamed(LAVA_GRID, ahead) : widened(GRID, ahead);

			const own = {
				...base,
				from: 0 as const,
				rows: base.rows.map((row) => [named ? null : "?", ...row]),
			};

			const body = named ? { ...own, names: widenedNamed(LAVA_GRID, ahead).names.map((row) => ["water", ...row]) } : own;

			const parsed = parseHeightGrid(body, named, ahead, 0).unwrap("own grid");
			expect(parsed).toEqual(body);
			expect(parseHeightGrid(body, named, ahead).isErr()).toBe(true);
			expect(parseHeightGrid(base, named, ahead, 0).isErr()).toBe(true);
		});
	});

	test("own-column metadata, widths and fluid names remain strict", () => {
		const own = { ...LAVA_GRID, from: 0, rows: LAVA_GRID.rows.map((row) => [null, ...row]), names: LAVA_GRID.names.map((row) => ["lava", ...row]) };
		expect(parseHeightGrid(own, true, 5, 0).isOk()).toBe(true);

		for (const bad of [1, -1, 2, "0", null]) expect(parseHeightGrid({ ...own, from: bad }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, rows: own.rows.map((row) => row.slice(1)) }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, names: own.names.map((row) => [null, ...row.slice(1)]) }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...own, x: 1 }, true, 5, 0).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, from: 0, rows: across(GRID.rows, 12) }, false, 10, 0).isErr()).toBe(true);
	});
});
