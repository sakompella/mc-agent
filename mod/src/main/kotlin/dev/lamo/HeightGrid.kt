package dev.lamo

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * What GET /height-grid may say (ADR-0001, height grid). This class is its whole allow-list: heights as text and the grid's turn
 * from the view, never coordinates, facing as a number, block names or labels.
 */
class HeightGridReport(
    /** How the grid's rows sit against the view, such as "grid turned 30° right of your view". */
    val turn: String,
    /** One row per lateral offset, far left first; in each, one cell per block ahead, nearest first. */
    val rows: List<List<String>>,
) {
    init {
        require(rows.size == HeightGrid.SIDE && rows.all { it.size == HeightGrid.SIDE }) { "the height grid is ${HeightGrid.SIDE} by ${HeightGrid.SIDE}" }
    }

    fun wire(): Map<String, Any> = linkedMapOf("turn" to turn, "rows" to rows)
}

/** The 5 by 5 block columns in front of the agent's own column, along the block axis nearest its facing, as text. */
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

    fun report(columns: Map<BlockColumn, ColumnHeights>, feet: BlockColumn, yawDeg: Double) =
        HeightGridReport(turnText(turnDeg(yawDeg)), cellColumns(feet, yawDeg).map { row -> row.map { cellText(columns[it]) } })

    fun turnText(deg: Int): String = when {
        deg == 0 -> "grid lined up with your view"
        else -> "grid turned ${abs(deg)}° ${if (deg > 0) "right" else "left"} of your view"
    }

    /** ASCII only. A trailing `?` always marks a bound, not a measurement. */
    fun cellText(heights: ColumnHeights?): String {
        val top = heights?.top
        val atLeast = heights?.atLeast
        val atMost = heights?.atMost
        return when {
            top != null -> signed(top)
            atLeast != null && atMost != null && atLeast == atMost -> signed(atLeast)
            // Bounds cross only around a part block, such as a slab between the two whole levels: the ground is between them.
            atLeast != null && atMost != null -> "${signed(minOf(atLeast, atMost))}..${signed(maxOf(atLeast, atMost))}?"
            atLeast != null -> ">=${signed(atLeast)}?"
            atMost != null -> "<=${signed(atMost)}?"
            else -> "?"
        }
    }

    private fun signed(n: Int) = if (n > 0) "+$n" else n.toString()
}
