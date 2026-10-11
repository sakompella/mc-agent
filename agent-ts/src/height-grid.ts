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

const LEVEL = "(0|[+-][1-9][0-9]{0,3})";

const Cell = Type.String({ pattern: `^(${LEVEL}|${LEVEL}\\.\\.${LEVEL}\\?|>=${LEVEL}\\?|<=${LEVEL}\\?|\\?)$` });

const Turn = Type.String({ pattern: "^grid (lined up with your view|turned (15|30|45)° (left|right) of your view)$" });

const Row = Type.Array(Cell, { minItems: 5, maxItems: 5 });

/** The body of `GET /height-grid`. Exactly these keys. */
const HeightGridSchema = Type.Object({ turn: Turn, rows: Type.Array(Row, { minItems: 5, maxItems: 5 }) }, { additionalProperties: false });

export function parseHeightGrid(raw: JsonValue): Result<HeightGrid, BadHeightGrid> {
	return Value.Check(HeightGridSchema, raw) ? Result.ok(raw) : Result.err(new BadHeightGrid({ message: "GET /height-grid did not answer a height grid" }));
}

const ROW_NAMES = ["far left", "left", "centre", "right", "far right"] as const;

/**
 * The grid as a few lines, for the value of a "Height grid" field: what a cell means with the grid's turn, then one row per lateral offset,
 * each from the nearest block out.
 */
export function renderHeightGrid(grid: HeightGrid): string {
	const rows = ROW_NAMES.map((name, i) => `${name}: ${(grid.rows[i] ?? []).join(" ")}`);

	return [`ground height of each block column against your feet (0), 1 to 5 blocks ahead, ${grid.turn}; a trailing ? is a bound, not a measurement.`, ...rows].join("\n");
}
