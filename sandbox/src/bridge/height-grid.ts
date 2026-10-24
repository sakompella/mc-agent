import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";
import { Name } from "./sight.ts";

/**
 * The height grid the lamo mod builds from what the screen shows (ADR-0030, `mod/README.md` "Height grid"): the ground height of the block
 * columns ahead, five rows of 5 cells, or of up to 10 on a run with `--grid-ahead`, plus a leading own rank with `--grid-from 0` (`mod/README.md` "How far ahead"), relative to the agent's
 * feet, and how the grid sits against the view. The patterns below admit no other text, so no
 * label or coordinate can reach a model through it. `names` is included by default with the height grid, unless disabled (ADR-0030): per cell, the English
 * display name of what the rays met on top of that column, or null when they met no block or fluid. Where they met a fluid's surface the
 * mod gives no height, only the name: that cell's entry in `rows` is null, and only on a run with names. Without `names`, heights only.
 */
export type HeightGrid = { from?: 0; turn: string; rows: readonly (readonly (string | null)[])[]; names?: readonly (readonly (string | null)[])[] };

export class BadHeightGrid extends TaggedError("BadHeightGrid")<{ message: string }> {}

/** A height in half blocks: `0`, `+0.5`, `-1.5`, `+12`. */
const LEVEL = "(0|[+-](0\\.5|[1-9][0-9]{0,3}(\\.5)?))";

const Cell = Type.String({ pattern: `^(${LEVEL}|${LEVEL}\\.\\.${LEVEL}\\?|>=${LEVEL}\\?|<=${LEVEL}\\?|\\?)$` });

const Turn = Type.String({ pattern: "^grid (lined up with your view|turned (15|30|45)° (left|right) of your view)$" });

/** The numbers of cells ahead a run may ask for with `--grid-ahead`. */
export const ASKABLE_AHEAD = [5, 6, 7, 8, 9, 10] as const;

export const GRID_FROM = [0, 1] as const;

export type GridFrom = (typeof GRID_FROM)[number];

export const DEFAULT_FROM: GridFrom = 1;

export type Ahead = (typeof ASKABLE_AHEAD)[number];

/** The cells ahead the mod gives when a request does not say. */
export const DEFAULT_AHEAD: Ahead = 5;

/** The most cells ahead a grid has. */
export const MAX_AHEAD: Ahead = 10;

const Row = Type.Array(Cell, { minItems: DEFAULT_AHEAD, maxItems: MAX_AHEAD + 1 });

const Grid = { from: Type.Optional(Type.Literal(0)), turn: Turn, rows: Type.Array(Row, { minItems: 5, maxItems: 5 }) };

/** The body of `GET /height-grid`. Exactly these keys. */
const HeightGridSchema = Type.Object(Grid, { additionalProperties: false });

/** A cell's name is the crosshair's kind of name (`sight.ts`), or null. */
const NameRow = Type.Array(Type.Union([Name, Type.Null()]), { minItems: DEFAULT_AHEAD, maxItems: MAX_AHEAD + 1 });

/** A cell with only a name has a null height (ADR-0030). */
const NamedRow = Type.Array(Type.Union([Cell, Type.Null()]), { minItems: DEFAULT_AHEAD, maxItems: MAX_AHEAD + 1 });

/** The body of `GET /height-grid?frame=N&names=1`. Exactly these keys; a null height is allowed only where the cell has a name. */
const NamedHeightGridSchema = Type.Object({ from: Type.Optional(Type.Literal(0)), turn: Turn, rows: Type.Array(NamedRow, { minItems: 5, maxItems: 5 }), names: Type.Array(NameRow, { minItems: 5, maxItems: 5 }) }, { additionalProperties: false });

const INTERVAL = /^([^.]+(?:\.5)?)\.\.(.+)\?$/u;

/** A `lo..hi?` cell is a pair of bounds only when lo is below hi; equal bounds are an exact height, which has its own form. */
const ordered = (cell: string): boolean => {
	const bounds = INTERVAL.exec(cell);

	return bounds === null || Number(bounds[1]) < Number(bounds[2]);
};

const inOrder = (grid: { rows: readonly (readonly (string | null)[])[] }): boolean => grid.rows.every((row) => row.every((cell) => cell === null || ordered(cell)));

/** The cells ahead in each row of a grid: the same in every row and, with names, in every row of names, and no more than the run asked for. */
const reaches = (grid: { rows: readonly (readonly unknown[])[]; names?: readonly (readonly unknown[])[]; from?: 0 }, ahead: number, from: GridFrom): boolean => {
	const width = grid.rows[0]?.length ?? 0;

	return (grid.from ?? DEFAULT_FROM) === from && width >= DEFAULT_AHEAD - from + 1 && width <= ahead - from + 1 && [...grid.rows, ...(grid.names ?? [])].every((row) => row.length === width);
};

/** A cell without a height says what it is instead. */
const nullsHaveNames = (grid: { rows: readonly (readonly (string | null)[])[]; names: readonly (readonly (string | null)[])[] }): boolean => grid.rows.every((row, i) => row.every((cell, j) => cell !== null || grid.names[i]?.[j] != null));

/**
 * The answer to `GET /height-grid`. [withNames] is whether the request asked for names: then the body must carry them, and otherwise it
 * must not. [from] must match the body's start rank, with no metadata allowed for default rank 1. [ahead] is the most cells ahead the request asked for. A body with fewer is still a grid (its text says the width it has, never
 * the number asked for); a mod older than `ahead` does not send one, it refuses the request with 400.
 */
export function parseHeightGrid(raw: JsonValue, withNames = false, ahead: number = DEFAULT_AHEAD, from: GridFrom = DEFAULT_FROM): Result<HeightGrid, BadHeightGrid> {
	const bad = Result.err(new BadHeightGrid({ message: "GET /height-grid did not answer a height grid" }));

	if (withNames) return Value.Check(NamedHeightGridSchema, raw) && inOrder(raw) && nullsHaveNames(raw) && reaches(raw, ahead, from) ? Result.ok(raw) : bad;

	return Value.Check(HeightGridSchema, raw) && inOrder(raw) && reaches(raw, ahead, from) ? Result.ok(raw) : bad;
}

/** What a height grid's text block in the conversation starts with. It sits right after the picture it belongs to. */
export const HEIGHT_GRID_LABEL = "Height grid: ";

const ROW_NAMES = ["far left", "left", "centre", "right", "far right"] as const;

const NAMES_LEGEND = " A cell is the height, then the name of what the rays met on top of that column, when they met a block or fluid; a name alone means they met that surface and no height is given; cells are separated by |.";

/** A cell with names on: the height and the name, one of them, or `?` for a cell with neither (the parser admits no such cell). */
const named = (height: string | null, name: string | null): string => (height === null ? (name ?? "?") : name === null ? height : `${height} ${name}`);

/**
 * The grid as a few lines, for the value of a "Height grid" field: what a cell means with the grid's turn, then one row per lateral offset,
 * each from the nearest block out. With names a cell is its height, then its name if it has one (a name alone where there is no height), and `|` separates cells.
 */
export function renderHeightGrid(grid: HeightGrid): string {
	const { names } = grid;
	const cells = (row: readonly (string | null)[], i: number): string => (names === undefined ? row.join(" ") : row.map((height, j) => named(height, names[i]?.[j] ?? null)).join(" | "));
	const rows = ROW_NAMES.map((name, i) => `${name}: ${cells(grid.rows[i] ?? [], i)}`);
	const from = grid.from ?? DEFAULT_FROM;
	const last = (grid.rows[0]?.length ?? DEFAULT_AHEAD) + from - 1;
	const legend = `ground height of each block column against your feet (0), in half blocks, ${from} to ${last} blocks ahead, ${grid.turn}; a trailing ? marks bounds, not an exact height.${names === undefined ? "" : NAMES_LEGEND}${from === 0 ? " The first cell of each row is beside your own column; the centre row starts at your own column. Only this frame is read; unseen cells stay ?." : ""}`;

	return [legend, ...rows].join("\n");
}
