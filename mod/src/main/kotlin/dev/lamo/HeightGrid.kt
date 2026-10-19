package dev.lamo

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * What GET /height-grid may say (ADR-0001, height grid, as amended by ADR-0041). This class is its whole allow-list: heights as text and
 * the grid's turn from the view, and only when asked for them, display names of what the rays met and the heights of fluid surfaces;
 * never coordinates, facing as a number or labels.
 */
class HeightGridReport(
    /** How the grid's rows sit against the view, such as "grid turned 30° right of your view". */
    val turn: String,
    /** One row per lateral offset, far left first; in each, one cell per block ahead, nearest first. */
    val rows: List<List<String>>,
    /** As [rows], with the surface of each fluid the rays met counted as a height, as a block top is (ADR-0041). Sent, in place of [rows], only with `names=1`. */
    val rowsWithFluids: List<List<String>>,
    /** The display name of what the rays met on top of each cell's column, laid out as [rows]; null where they met none. Sent only with `names=1`. */
    val names: List<List<String?>>,
) {
    init {
        require(rows.size == HeightGrid.SIDE && rows.all { it.size == HeightGrid.SIDE }) { "the height grid is ${HeightGrid.SIDE} by ${HeightGrid.SIDE}" }
        require(rowsWithFluids.size == HeightGrid.SIDE && rowsWithFluids.all { it.size == HeightGrid.SIDE }) { "the height grid is ${HeightGrid.SIDE} by ${HeightGrid.SIDE}" }
        require(names.size == HeightGrid.SIDE && names.all { it.size == HeightGrid.SIDE }) { "the grid's names are ${HeightGrid.SIDE} by ${HeightGrid.SIDE}" }
        require(names.all { row -> row.all { it == null || Sight.isName(it) } }) { "not a display name in $names" }
    }

    /** Without [withNames] this is exactly the answer from before names existed: heights of blocks only. */
    fun wire(withNames: Boolean): Map<String, Any> =
        if (withNames) linkedMapOf("turn" to turn, "rows" to rowsWithFluids, "names" to names) else linkedMapOf("turn" to turn, "rows" to rows)
}

/** The 5 by 5 block columns in front of the agent's own column, along the block axis nearest its facing, as text and, on request, names. */
object HeightGrid {
    const val SIDE = 5

    /** Row offsets to the right of the grid's forward axis, far left first. */
    val LATERAL = -2..2

    /** Blocks ahead of the agent's column, nearest first. */
    val AHEAD = 1..SIDE

    /** The block axes a yaw can snap to, in quarter turns from south. Minecraft's yaw 0 faces +z and grows turning right. */
    private val FORWARD = listOf(BlockColumn(0, 1), BlockColumn(-1, 0), BlockColumn(0, -1), BlockColumn(1, 0))

    /** Quarter turns from south of the block axis nearest [yawDeg], 0..3. */
    private fun quarter(yawDeg: Double) = Math.floorMod((yawDeg / 90).roundToInt(), 4)

    /** How far the grid's forward axis is turned from the view, to the nearest 15°, -45..45. Positive is to the right. */
    fun turnDeg(yawDeg: Double): Int {
        val viewFromAxis = yawDeg - 90.0 * (yawDeg / 90).roundToInt()
        return (-viewFromAxis / 15).roundToInt() * 15
    }

    /** The column of each cell: row by row as in [LATERAL], each by [AHEAD]. */
    fun cellColumns(feet: BlockColumn, yawDeg: Double): List<List<BlockColumn>> {
        val q = quarter(yawDeg)
        val forward = FORWARD[q]
        val right = FORWARD[(q + 1) % 4]
        return LATERAL.map { r -> AHEAD.map { d -> BlockColumn(feet.x + d * forward.x + r * right.x, feet.z + d * forward.z + r * right.z) } }
    }

    /** [columns] are the heights of blocks only; [columnsWithFluids] count fluid surfaces too ([HeightColumns.withFluidSurfaces]). */
    fun report(columns: Map<BlockColumn, ColumnHeights>, columnsWithFluids: Map<BlockColumn, ColumnHeights>, names: Map<BlockColumn, String>, feet: BlockColumn, yawDeg: Double): HeightGridReport {
        val cells = cellColumns(feet, yawDeg)
        fun text(heights: Map<BlockColumn, ColumnHeights>) = cells.map { row -> row.map { cellText(heights[it]) } }
        return HeightGridReport(turnText(turnDeg(yawDeg)), text(columns), text(columnsWithFluids), cells.map { row -> row.map { names[it] } })
    }

    fun turnText(deg: Int): String = when {
        deg == 0 -> "grid lined up with your view"
        else -> "grid turned ${abs(deg)}° ${if (deg > 0) "right" else "left"} of your view"
    }

    /** ASCII only. Equal bounds are an exact height; otherwise a trailing `?` marks bounds. */
    fun cellText(heights: ColumnHeights?): String {
        val atLeast = heights?.atLeast
        val atMost = heights?.atMost
        return when {
            atLeast != null && atLeast == atMost -> atLeast.text()
            atLeast != null && atMost != null -> "${atLeast.text()}..${atMost.text()}?"
            atLeast != null -> ">=${atLeast.text()}?"
            atMost != null -> "<=${atMost.text()}?"
            else -> "?"
        }
    }
}
