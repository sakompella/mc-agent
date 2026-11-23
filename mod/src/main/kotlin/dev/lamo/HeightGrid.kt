package dev.lamo

import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * What GET /height-grid may say (ADR-0030, height grid and names). This class is its whole allow-list: heights as text and the grid's turn from the view, and
 * only when asked for them, game ids of what the rays met; never coordinates, facing as a number or labels. It holds the cells up to [HeightGrid.MAX_AHEAD]
 * blocks ahead; [wire] says as many of them as the request asked for.
 */
class HeightGridReport(
    /** How the grid's rows sit against the view, such as "grid turned 30° right of your view". */
    val turn: String,
    /** One row per lateral offset, far left first; in each, one cell per block ahead, nearest first, all rows the same length. */
    val rows: List<List<String>>,
    /** The game id of what the rays met on top of each cell's column, laid out as [rows]; null where they met none. Sent only with `names=1`. */
    val names: List<List<String?>>,
    /**
     * The cells whose top is a fluid's surface, laid out as [rows]. With `names=1` such a cell has no height: null in `rows`, its name alone says what it is.
     */
    val fluid: List<List<Boolean>>,
    /** First forward rank held internally. The wire adds it only for an own-column request. */
    val from: Int = HeightGrid.DEFAULT_FROM,
    /**
     * The ground under the feet and 1 to 3 blocks along each way the move keys walk, read from the world whatever the camera's pitch. Sent only with `near=1`.
     */
    val near: NearGround? = null,
) {
    init {
        val lateral = HeightGrid.LATERAL.count()
        val ahead = (rows.firstOrNull()?.size ?: 0) + from - 1
        require(from in HeightGrid.FROM) { "from $from is not one of ${HeightGrid.FROM}" }
        val width = ahead - from + 1
        require(ahead in HeightGrid.ASKABLE) { "the height grid has $ahead cells ahead, not ${HeightGrid.ASKABLE}" }
        require(rows.size == lateral && rows.all { it.size == width }) { "the height grid is $lateral by $ahead" }
        require(names.size == lateral && names.all { it.size == width }) { "the grid's names are $lateral by $ahead" }
        require(names.all { row -> row.all { it == null || Sight.isName(it) } }) { "not a game id in $names" }
        require(fluid.size == lateral && fluid.all { it.size == width }) { "the grid's fluid cells are $lateral by $ahead" }
        require(fluid.indices.all { i -> fluid[i].indices.all { j -> !fluid[i][j] || names[i][j] != null } }) { "a fluid cell without a name" }
    }

    /**
     * Ranks [from] through [ahead] of each row. Without [withNames], and at [HeightGrid.DEFAULT_AHEAD], this is exactly the answer from before names and
     * `ahead` existed: five rows of five, every cell a height text.
     */
    fun wire(withNames: Boolean, ahead: Int = HeightGrid.DEFAULT_AHEAD, from: Int = HeightGrid.DEFAULT_FROM, withNear: Boolean = false): Map<String, Any> {
        require(from in HeightGrid.FROM && from >= this.from) { "from $from is not held by this grid" }
        val start = from - this.from
        val end = ahead - this.from + 1
        require(ahead in HeightGrid.ASKABLE && end <= rows[0].size) { "ahead $ahead is not held by this grid" }
        val nearRows = rows.map { it.subList(start, end) }
        val body =
            if (!withNames) linkedMapOf<String, Any>("turn" to turn, "rows" to nearRows)
            else
                linkedMapOf(
                    "turn" to turn,
                    "rows" to nearRows.mapIndexed { i, row -> row.mapIndexed { j, cell -> cell.takeUnless { fluid[i][j + start] } } },
                    "names" to names.map { it.subList(start, end) },
                )
        if (from == 0) body["from"] = 0
        if (withNear) body["near"] = requireNotNull(near) { "this grid holds no near ground" }.wire()
        return body
    }
}

/**
 * What a `GET /height-grid` request may ask for beyond the frame: `frame=N`, then `&names=1`, then `&ahead=K`, then `&from=0|1`, then `&near=1`, in that order.
 */
data class HeightGridQuery(val frame: Long, val names: Boolean, val ahead: Int, val from: Int = HeightGrid.DEFAULT_FROM, val near: Boolean = false) {
    companion object {
        private val shape = Regex("$FRAME_PARAM(&names=1)?(?:&ahead=(5|6|7|8|9|10))?(?:&from=(0|1))?(&near=1)?")

        /** 400 (an [IllegalArgumentException]) for any other query. */
        fun parse(query: String?): HeightGridQuery {
            val match =
                requireNotNull(shape.matchEntire(query.orEmpty())) {
                    "Expected frame=<X-Frame-Id of a frame>, then optionally &names=1, " +
                        "then &ahead=${HeightGrid.ASKABLE.first}..${HeightGrid.ASKABLE.last}, then &from=0|1, then &near=1"
                }
            val (frame, names, ahead) = match.destructured
            val (from, near) = match.groupValues.takeLast(2)
            return HeightGridQuery(
                frame.toLong(),
                names.isNotEmpty(),
                ahead.ifEmpty { null }?.toInt() ?: HeightGrid.DEFAULT_AHEAD,
                from.ifEmpty { null }?.toInt() ?: HeightGrid.DEFAULT_FROM,
                near.isNotEmpty(),
            )
        }
    }
}

/** The block columns at or in front of the agent's own column, along the block axis nearest its facing, five rows wide, as text and, on request, names. */
object HeightGrid {
    private const val TURN_STEP_DEG = 15

    const val DEFAULT_FROM = 1

    val FROM = 0..DEFAULT_FROM

    /** How far ahead the grid goes when a request does not say (and the only way it went before `ahead`). */
    const val DEFAULT_AHEAD = 5

    /** The furthest ahead a request may ask for. */
    const val MAX_AHEAD = 10

    /** The numbers of cells ahead a request may ask for. */
    val ASKABLE = DEFAULT_AHEAD..MAX_AHEAD

    /** Row offsets to the right of the grid's forward axis, far left first. */
    val LATERAL = -2..2

    /** Blocks ahead of the agent's column, nearest first, as far as the report holds them. */
    val AHEAD = 1..MAX_AHEAD

    /** The block axes a yaw can snap to, in quarter turns from south. Minecraft's yaw 0 faces +z and grows turning right. */
    private val FORWARD = listOf(BlockColumn(0, 1), BlockColumn(-1, 0), BlockColumn(0, -1), BlockColumn(1, 0))

    /** Quarter turns from south of the block axis nearest [yawDeg], 0..3. */
    private fun quarter(yawDeg: Double) = Math.floorMod((yawDeg / QUARTER_TURN_DEGREES).roundToInt(), FORWARD.size)

    /** How far the grid's forward axis is turned from the view, to the nearest 15°, -45..45. Positive is to the right. */
    fun turnDeg(yawDeg: Double): Int {
        val viewFromAxis = yawDeg - QUARTER_TURN_DEGREES * (yawDeg / QUARTER_TURN_DEGREES).roundToInt()
        return (-viewFromAxis / TURN_STEP_DEG).roundToInt() * TURN_STEP_DEG
    }

    /** The column of each cell: row by row as in [LATERAL], each by [AHEAD]. */
    fun cellColumns(feet: BlockColumn, yawDeg: Double, from: Int = DEFAULT_FROM): List<List<BlockColumn>> {
        require(from in FROM)
        val q = quarter(yawDeg)
        val forward = FORWARD[q]
        val right = FORWARD[(q + 1) % 4]
        return LATERAL.map { r -> (from..MAX_AHEAD).map { d -> BlockColumn(feet.x + d * forward.x + r * right.x, feet.z + d * forward.z + r * right.z) } }
    }

    fun report(
        columns: Map<BlockColumn, ColumnHeights>,
        tops: Map<BlockColumn, ColumnNames.Top>,
        feet: BlockColumn,
        yawDeg: Double,
        near: NearGround? = null,
    ): HeightGridReport {
        val cells = cellColumns(feet, yawDeg, from = 0)
        return HeightGridReport(
            turnText(turnDeg(yawDeg)),
            cells.map { row -> row.map { cellText(columns[it]) } },
            cells.map { row -> row.map { tops[it]?.name } },
            cells.map { row -> row.map { tops[it]?.fluid == true } },
            from = 0,
            near = near,
        )
    }

    fun turnText(deg: Int): String =
        if (deg == 0) "grid lined up with your view" else "grid turned ${abs(deg)}° ${if (deg > 0) "right" else "left"} of your view"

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
