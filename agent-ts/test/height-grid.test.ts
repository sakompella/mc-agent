import { afterEach, describe, expect, test } from "bun:test";
import type { Message } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { parseHeightGrid, renderHeightGrid } from "../src/height-grid.ts";
import { controlContext } from "../src/policy/classifier.ts";
import { stateText } from "../src/policy/decider.ts";
import { Harness } from "../src/sim/harness.ts";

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

const level = fc.oneof(fc.constant("0"), fc.integer({ min: 1, max: 300 }).chain((n) => fc.constantFrom(`+${n}`, `-${n}`)));

const cell = fc.oneof(level, fc.tuple(level, level).map(([a, b]) => `${a}..${b}?`), level.map((l) => `>=${l}?`), level.map((l) => `<=${l}?`), fc.constant("?"));

const turn = fc.oneof(fc.constant("grid lined up with your view"), fc.tuple(fc.constantFrom(15, 30, 45), fc.constantFrom("left", "right")).map(([deg, side]) => `grid turned ${deg}° ${side} of your view`));

const grids = fc.record({ turn, rows: fc.array(fc.array(cell, { minLength: 5, maxLength: 5 }), { minLength: 5, maxLength: 5 }) });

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
		for (const bad of ["lava", "1", "+01", "-0", "0?", ">=2?", "+1 wall", "", "+12345"]) expect(parseHeightGrid(withRow(2, ["0", "0", bad, "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "grid turned 20° left of your view" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, turn: "facing north" }).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, rows: GRID.rows.slice(1) }).isErr()).toBe(true);
		expect(parseHeightGrid(withRow(0, ["0", "0", "0", "0"])).isErr()).toBe(true);
		expect(parseHeightGrid({ ...GRID, x: 12 }).isErr()).toBe(true);
		expect(parseHeightGrid(null).isErr()).toBe(true);
	});

	test("the text a model reads", () => {
		expect(renderHeightGrid(GRID)).toBe(
			[
				"ground height of each block column against your feet (0), 1 to 5 blocks ahead, grid turned 30° left of your view; a trailing ? is a bound, not a measurement.",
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
