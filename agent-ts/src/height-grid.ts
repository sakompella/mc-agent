import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Name } from "./sight.ts";

/**
 * The height grid the lamo mod builds from what the screen shows (ADR-0001, `mod/README.md` "Height grid"): the ground height of the 5 by 5
 * block columns ahead, relative to the agent's feet, and how the grid sits against the view. The patterns below admit no other text, so no
 * label or coordinate can reach a model through it. `names` is there only on a run with `--grid-names` (ADR-0041): per cell, the English
 * display name of what the rays met on top of that column, or null when they met no block or fluid. Without it, heights only.
 */
export type HeightGrid = { turn: string; rows: readonly (readonly string[])[]; names?: readonly (readonly (string | null)[])[] };

export class BadHeightGrid extends TaggedError("BadHeightGrid")<{ message: string }> {}

/** A height in half blocks: `0`, `+0.5`, `-1.5`, `+12`. */
const LEVEL = "(0|[+-](0\\.5|[1-9][0-9]{0,3}(\\.5)?))";

const Cell = Type.String({ pattern: `^(${LEVEL}|${LEVEL}\\.\\.${LEVEL}\\?|>=${LEVEL}\\?|<=${LEVEL}\\?|\\?)$` });

const Turn = Type.String({ pattern: "^grid (lined up with your view|turned (15|30|45)° (left|right) of your view)$" });

const Row = Type.Array(Cell, { minItems: 5, maxItems: 5 });

const Grid = { turn: Turn, rows: Type.Array(Row, { minItems: 5, maxItems: 5 }) };

/** The body of `GET /height-grid`. Exactly these keys. */
const HeightGridSchema = Type.Object(Grid, { additionalProperties: false });

/** A cell's name is the crosshair's kind of name (`sight.ts`), or null. */
const NameRow = Type.Array(Type.Union([Name, Type.Null()]), { minItems: 5, maxItems: 5 });

/** The body of `GET /height-grid?frame=N&names=1`. Exactly these keys. */
const NamedHeightGridSchema = Type.Object({ ...Grid, names: Type.Array(NameRow, { minItems: 5, maxItems: 5 }) }, { additionalProperties: false });

const INTERVAL = /^([^.]+(?:\.5)?)\.\.(.+)\?$/u;

/** A `lo..hi?` cell is a pair of bounds only when lo is below hi; equal bounds are an exact height, which has its own form. */
const ordered = (cell: string): boolean => {
	const bounds = INTERVAL.exec(cell);

	return bounds === null || Number(bounds[1]) < Number(bounds[2]);
};

const inOrder = (grid: { rows: readonly (readonly string[])[] }): boolean => grid.rows.every((row) => row.every(ordered));

/** The answer to `GET /height-grid`. [withNames] is whether the request asked for names: then the body must carry them, and otherwise it must not. */
export function parseHeightGrid(raw: JsonValue, withNames = false): Result<HeightGrid, BadHeightGrid> {
	const bad = Result.err(new BadHeightGrid({ message: "GET /height-grid did not answer a height grid" }));

	if (withNames) return Value.Check(NamedHeightGridSchema, raw) && inOrder(raw) ? Result.ok(raw) : bad;

	return Value.Check(HeightGridSchema, raw) && inOrder(raw) ? Result.ok(raw) : bad;
}

/** What a height grid's text block in the conversation starts with. It sits right after the picture it belongs to. */
export const HEIGHT_GRID_LABEL = "Height grid: ";

const ROW_NAMES = ["far left", "left", "centre", "right", "far right"] as const;

const NAMES_LEGEND = " A cell is the height, then the name of what the rays met on top of that column, when they met a block or fluid, whose height is its surface; cells are separated by |.";

const named = (height: string, name: string | null): string => (name === null ? height : `${height} ${name}`);

/**
 * The grid as a few lines, for the value of a "Height grid" field: what a cell means with the grid's turn, then one row per lateral offset,
 * each from the nearest block out. With names a cell is its height, then its name if it has one, and `|` separates cells.
 */
export function renderHeightGrid(grid: HeightGrid): string {
	const { names } = grid;
	const cells = (row: readonly string[], i: number): string => (names === undefined ? row.join(" ") : row.map((height, j) => named(height, names[i]?.[j] ?? null)).join(" | "));
	const rows = ROW_NAMES.map((name, i) => `${name}: ${cells(grid.rows[i] ?? [], i)}`);
	const legend = `ground height of each block column against your feet (0), in half blocks, 1 to 5 blocks ahead, ${grid.turn}; a trailing ? marks bounds, not an exact height.${names === undefined ? "" : NAMES_LEGEND}`;

	return [legend, ...rows].join("\n");
}
