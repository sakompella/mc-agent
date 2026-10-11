package dev.lamo

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** A point or a direction in world space, in blocks. The height grid math uses it instead of Minecraft's types so it can be tested alone. */
data class Vector3(val x: Double, val y: Double, val z: Double) {
    operator fun plus(o: Vector3) = Vector3(x + o.x, y + o.y, z + o.z)

    operator fun minus(o: Vector3) = Vector3(x - o.x, y - o.y, z - o.z)

    operator fun times(k: Double) = Vector3(x * k, y * k, z * k)

    operator fun unaryMinus() = Vector3(-x, -y, -z)

    fun normalized(): Vector3 = this * (1.0 / sqrt(x * x + y * y + z * z))
}

/** The face of a block a ray met, by its outward normal. */
enum class Face(val dx: Int, val dy: Int, val dz: Int) {
    UP(0, 1, 0),
    DOWN(0, -1, 0),
    NORTH(0, 0, -1),
    SOUTH(0, 0, 1),
    WEST(-1, 0, 0),
    EAST(1, 0, 0),
}

/** A block column of the world: every block with this x and z. */
data class BlockColumn(val x: Int, val z: Int)

/** A height in half blocks: 3 is one and a half blocks up. The grid reports heights to the nearest half block (ADR-0001). */
@JvmInline
value class HalfBlocks(val halves: Int) : Comparable<HalfBlocks> {
    override fun compareTo(other: HalfBlocks) = halves.compareTo(other.halves)

    /** ASCII and signed, except 0: `0`, `+0.5`, `-1.5`, `+2`. */
    fun text(): String {
        val sign = if (halves > 0) "+" else if (halves < 0) "-" else ""
        val whole = abs(halves) / 2
        return if (abs(halves) % 2 == 0) "$sign$whole" else "$sign$whole.5"
    }

    companion object {
        /** Float slack, so a height exactly on a quarter block, such as 0.25, always rounds the same way. */
        private const val EPS = 1e-6

        /** The half block nearest [blocks], a quarter rounding down. It never decreases as [blocks] grows, so it keeps every bound a bound. */
        fun nearest(blocks: Double) = HalfBlocks(ceil(2 * blocks - 0.5 - EPS).toInt())
    }
}

/** What a ray met where it ended. */
sealed interface RayEnd {
    /** Nothing within the ray's length: its reach, or the distance where the game's fog hides everything. */
    data object Clear : RayEnd

    /** Something drawn that is not a block: an entity or a fluid's surface. It stops the ray and says nothing of the ground. */
    data object NotGround : RayEnd

    /**
     * The drawn shape of the block at [x], [y], [z]. [collisionTops] are the tops (world y) of its collision boxes; there are none for
     * a block one walks through, such as grass or a flower.
     */
    class Block(val x: Int, val y: Int, val z: Int, val face: Face, val collisionTops: List<Double>, val airBoundsSafe: Boolean = true) : RayEnd
}

/** One ray from the eye. It crossed empty space for [length] blocks along [direction] (a unit vector) and then met [end]. */
class RaySample(val eye: Vector3, val direction: Vector3, val length: Double, val end: RayEnd)

/**
 * What the rays prove about the ground of one column (see [HeightColumns]), to the nearest half block: the ground is at least [atLeast]
 * and at most [atMost]. Null where nothing is proven. Equal bounds are an exact height.
 */
data class ColumnHeights(val atLeast: HalfBlocks?, val atMost: HalfBlocks?) {
    init {
        require(atLeast == null || atMost == null || atLeast <= atMost) { "bounds $atLeast..$atMost contradict each other" }
    }

    val exact: HalfBlocks? get() = atLeast?.takeIf { it == atMost }
}

/**
 * Turns rays into per-column ground heights (ADR-0001, height grid). Each ray tells only about the columns it crossed before its end and
 * the block it ended on, so nothing behind the first thing it met can reach the result.
 *
 * The ground of a column is the highest top of a block's collision box in it at or below the agent's eye, relative to the feet block. A
 * ray proves a lower bound when it ends on a block: the block's collision tops at or below the eye are tops of the column. It proves an
 * upper bound only together with others: a top above the bound must be ruled out all the way up to the eye, by blocks the rays met (one
 * block per block space, whose collision tops are known) and by empty space the rays crossed. Empty space rules out a top only for a
 * box that spans its column and is at least [MIN_THICKNESS] thick; that holds for full blocks, slabs and stairs' bottoms, not for a
 * floating trapdoor or the narrow part of a stair, fence or wall, which can hide in a gap between the rays.
 */
object HeightColumns {
    /** The thinnest collision box empty space can rule out: half a block, the grid's resolution. */
    const val MIN_THICKNESS = 0.5

    /** Empty space is counted up to this far before a hit, so the float error of a hit point never counts the hit block as empty. */
    private const val END_MARGIN = 1e-4

    /** Float slack in comparing heights. */
    private const val EPS = 1e-6

    /** Possible tops above [from] and below [to] (up to and including [to] when [closed]) are ruled out. */
    private class RuledOut(val from: Double, val to: Double, val closed: Boolean) {
        fun covers(y: Double) = y > from && (y < to || (closed && y <= to))
    }

    private class Evidence {
        var highestTop: Double? = null
        var airBoundsSafe = true
        val ruledOut = ArrayList<RuledOut>()

        fun top(y: Double) {
            highestTop = max(highestTop ?: y, y)
        }

        /** The block space from [level] up holds a block the rays met, so every top within it is one of that block's. */
        fun blockSpace(level: Int) {
            ruledOut.add(RuledOut(level.toDouble(), level + 1.0, closed = true))
        }

        /** A ray crossed empty space from [low] to [high]: any box of at least [MIN_THICKNESS] with a top in between would have stopped it. */
        fun empty(low: Double, high: Double) {
            ruledOut.add(RuledOut(low + EPS, high + MIN_THICKNESS, closed = false))
        }

        fun heights(eye: Double): ColumnHeights {
            val top = highestTop
            val atMost = if (!airBoundsSafe) null else proofFloor(eye)?.let { HalfBlocks.nearest(max(it, top ?: it)) }
            return ColumnHeights(top?.let(HalfBlocks::nearest), atMost)
        }

        /** The lowest y such that every top above it, up to [eye], is ruled out; null when a top at [eye] itself is possible. */
        private fun proofFloor(eye: Double): Double? {
            var floor = eye
            var covered = false
            while (true) {
                floor = ruledOut.filter { it.covers(floor) }.minOfOrNull { it.from } ?: return if (covered) floor else null
                covered = true
            }
        }
    }

    /** [feetY] is the y of the feet block and [eyeY] the eye's, where the rays start. Heights are relative to the feet block. */
    fun accumulate(rays: Iterable<RaySample>, feetY: Int, eyeY: Double): Map<BlockColumn, ColumnHeights> {
        val eye = eyeY - feetY
        val evidence = HashMap<BlockColumn, Evidence>()
        fun at(column: BlockColumn) = evidence.getOrPut(column, ::Evidence)
        for (ray in rays) {
            val block = ray.end as? RayEnd.Block
            val hitColumn = block?.let { BlockColumn(it.x, it.z) }
            val sideHit = block != null && block.face.dy == 0
            crossColumns(ray) { column, low, high ->
                // A side face is on the hit column's edge: the ray never crossed that column's air, whatever the float error says.
                if (!(sideHit && column == hitColumn)) at(column).empty(low - feetY, high - feetY)
            }
            if (block == null || hitColumn == null) continue
            val column = at(hitColumn)
            column.airBoundsSafe = column.airBoundsSafe && block.airBoundsSafe
            if (block.airBoundsSafe) column.blockSpace(block.y - feetY)
            for (top in block.collisionTops) if (top - feetY <= eye + EPS) column.top(top - feetY)
        }
        return evidence.mapValues { it.value.heights(eye) }
    }

    /** Every column the ray's empty part crosses for a positive length, seen from above, with the lowest and highest y of the ray in it. */
    private inline fun crossColumns(ray: RaySample, visit: (BlockColumn, Double, Double) -> Unit) {
        val reach = (if (ray.end == RayEnd.Clear) ray.length else ray.length - END_MARGIN).coerceAtLeast(0.0)
        val (ox, oy, oz) = ray.eye
        val (dx, dy, dz) = ray.direction
        var x = floor(ox).toInt()
        var z = floor(oz).toInt()
        val stepX = if (dx > 0) 1 else -1
        val stepZ = if (dz > 0) 1 else -1
        val deltaX = if (dx == 0.0) Double.POSITIVE_INFINITY else 1 / abs(dx)
        val deltaZ = if (dz == 0.0) Double.POSITIVE_INFINITY else 1 / abs(dz)
        var nextX = if (dx == 0.0) Double.POSITIVE_INFINITY else (if (dx > 0) x + 1 - ox else ox - x) * deltaX
        var nextZ = if (dz == 0.0) Double.POSITIVE_INFINITY else (if (dz > 0) z + 1 - oz else oz - z) * deltaZ
        var entered = 0.0
        while (true) {
            val leaves = min(min(nextX, nextZ), reach)
            // A corner the ray only touches is crossed for no length: it proves nothing about that column.
            if (leaves - entered > EPS) {
                val a = oy + dy * entered
                val b = oy + dy * leaves
                visit(BlockColumn(x, z), min(a, b), max(a, b))
            }
            if (leaves >= reach) return
            if (nextX < nextZ) {
                x += stepX
                entered = nextX
                nextX += deltaX
            } else {
                z += stepZ
                entered = nextZ
                nextZ += deltaZ
            }
        }
    }
}
