import type { JsonValue } from "@earendil-works/chord";
import { Type } from "@earendil-works/pi-ai";
import { Result, TaggedError } from "better-result";
import { Value } from "typebox/value";

/**
 * The height grid the lamo mod builds from what the screen shows (ADR-0001, `mod/README.md` "Height grid"): the ground height of the 5 by 5
 * block columns ahead, relative to the agent's feet, and how the grid sits against the view. Heights only: the patterns below admit no
 * other text, so no block name, label or coordinate can reach a model through it.
 */
export type HeightGrid = { turn: string; rows: readonly (readonly string[])[] };

export class BadHeightGrid extends TaggedError("BadHeightGrid")<{ message: string }> {}

/** A height in half blocks: `0`, `+0.5`, `-1.5`, `+12`. */
const LEVEL = "(0|[+-](0\\.5|[1-9][0-9]{0,3}(\\.5)?))";

const Cell = Type.String({ pattern: `^(${LEVEL}|${LEVEL}\\.\\.${LEVEL}\\?|>=${LEVEL}\\?|<=${LEVEL}\\?|\\?)$` });

const Turn = Type.String({ pattern: "^grid (lined up with your view|turned (15|30|45)° (left|right) of your view)$" });

const Row = Type.Array(Cell, { minItems: 5, maxItems: 5 });

/** The body of `GET /height-grid`. Exactly these keys. */
const HeightGridSchema = Type.Object({ turn: Turn, rows: Type.Array(Row, { minItems: 5, maxItems: 5 }) }, { additionalProperties: false });

const INTERVAL = /^([^.]+(?:\.5)?)\.\.(.+)\?$/u;

/** A `lo..hi?` cell is a pair of bounds only when lo is below hi; equal bounds are an exact height, which has its own form. */
const ordered = (cell: string): boolean => {
	const bounds = INTERVAL.exec(cell);

	return bounds === null || Number(bounds[1]) < Number(bounds[2]);
};

export function parseHeightGrid(raw: JsonValue): Result<HeightGrid, BadHeightGrid> {
	return Value.Check(HeightGridSchema, raw) && raw.rows.every((row) => row.every(ordered)) ? Result.ok(raw) : Result.err(new BadHeightGrid({ message: "GET /height-grid did not answer a height grid" }));
}

/** What a height grid's text block in the conversation starts with. It sits right after the picture it belongs to. */
export const HEIGHT_GRID_LABEL = "Height grid: ";

const ROW_NAMES = ["far left", "left", "centre", "right", "far right"] as const;

/**
 * The grid as a few lines, for the value of a "Height grid" field: what a cell means with the grid's turn, then one row per lateral offset,
 * each from the nearest block out.
 */
export function renderHeightGrid(grid: HeightGrid): string {
	const rows = ROW_NAMES.map((name, i) => `${name}: ${(grid.rows[i] ?? []).join(" ")}`);

	return [`ground height of each block column against your feet (0), in half blocks, 1 to 5 blocks ahead, ${grid.turn}; a trailing ? marks bounds, not an exact height.`, ...rows].join("\n");
}
