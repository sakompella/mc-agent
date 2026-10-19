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

    fun length() = sqrt(x * x + y * y + z * z)

    fun normalized(): Vector3 = this * (1.0 / length())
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

    /** The face actually seen; [surfaceY] is null unless that drawn face coincides with a collision face. */
    class Block(val x: Int, val y: Int, val z: Int, val face: Face, val surfaceY: Double?, val airBoundsSafe: Boolean) : RayEnd

}

/**
 * One ray from the eye. It crossed empty space for [length] blocks along [direction] (a unit vector) and then met [end], which is
 * [stop]: null when the ray ended clear.
 */
class RaySample(val eye: Vector3, val direction: Vector3, val length: Double, val end: RayEnd, val stop: Stop? = null)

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
 * A visible colliding top measures that surface exactly. A visible colliding side proves only the height of its hit point as a lower
 * bound. Neither reveals other collision tops in the same block. Empty-space upper bounds assume full-width half-block geometry;
 * any complex shape hit disables those bounds for the entire column. Completely missed narrow/thin shapes remain a sampling limit.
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
        var highestSide: Double? = null
        var airBoundsSafe = true
        val ruledOut = ArrayList<RuledOut>()

        fun hit(face: Face, y: Double) {
            if (face == Face.UP) highestTop = max(highestTop ?: y, y)
            else if (face.dy == 0) highestSide = max(highestSide ?: y, y)
        }

        /** A ray crossed empty space from [low] to [high]: any box of at least [MIN_THICKNESS] with a top in between would have stopped it. */
        fun empty(low: Double, high: Double) {
            ruledOut.add(RuledOut(low + EPS, high + MIN_THICKNESS, closed = false))
        }

        fun heights(eye: Double): ColumnHeights {
            val top = highestTop
            val side = highestSide
            val lower = listOfNotNull(top, side).maxOrNull()
            if (top != null && (side == null || side <= top + EPS)) {
                val exact = HalfBlocks.nearest(top)
                return ColumnHeights(exact, exact)
            }
            val atMost = if (!airBoundsSafe) null else proofFloor(eye)?.let { HalfBlocks.nearest(max(it, lower ?: it)) }
            return ColumnHeights(lower?.let(HalfBlocks::nearest), atMost)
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

    /**
     * The rays as if the fluid surface each met from outside were a block face (ADR-0041): its top gives the height of the surface
     * exactly, its side that height as a lower bound, and its underside nothing, as for blocks. A ray that was inside a fluid is left as it
     * was. The column's empty-space upper bounds are off ([RayEnd.Block.airBoundsSafe] false): they assume full-width half blocks, and a
     * fluid can be a thinner layer than the half block that air can rule out.
     */
    fun withFluidSurfaces(rays: List<RaySample>): List<RaySample> = rays.map { ray ->
        val stop = ray.stop as? Stop.Fluid
        val face = stop?.face
        if (stop == null || face == null || face == Face.DOWN) ray
        else RaySample(ray.eye, ray.direction, ray.length, RayEnd.Block(stop.x, stop.y, stop.z, face, ray.eye.y + ray.direction.y * ray.length, airBoundsSafe = false), stop)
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
            // Air only rules out tops up to the eye. A side in the eye's block layer may belong to a taller surface outside that proof.
            column.airBoundsSafe = column.airBoundsSafe && block.airBoundsSafe && !(block.face.dy == 0 && block.y + 1.0 > eyeY)
            block.surfaceY?.let { column.hit(block.face, it - feetY) }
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
