package dev.lamo

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.sqrt
import kotlin.math.tan

/** A point or a direction in world space, in blocks. The height grid math uses it instead of Minecraft's types so it can be tested alone. */
data class Vector3(val x: Double, val y: Double, val z: Double) {
    operator fun plus(o: Vector3) = Vector3(x + o.x, y + o.y, z + o.z)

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

/**
 * One ray from the eye. It crossed empty space for [length] blocks along [direction] (a unit vector) and then met [face] of a block,
 * or, when [face] is null, met nothing within [length].
 */
class RaySample(val eye: Vector3, val direction: Vector3, val length: Double, val face: Face?) {
    val end: Vector3 get() = eye + direction * length
}

/**
 * What the rays prove about the ground height of one column, in whole blocks relative to the feet block. [top] is measured: a ray
 * landed on it. [atLeast] and [atMost] are bounds: a side face proves the ground reaches that high, and empty space a ray crossed
 * proves it is no higher. Null where no ray says anything.
 */
data class ColumnHeights(val top: Int?, val atLeast: Int?, val atMost: Int?)

/** The rays through a fixed grid of screen points. */
object ScreenRays {
    const val ACROSS = 64
    const val DOWN = 36

    /**
     * Unit directions through the centres of an [ACROSS] by [DOWN] grid spread evenly over the screen, row by row from the top left,
     * for a perspective camera with this vertical field of view and aspect (width over height).
     */
    fun directions(forward: Vector3, up: Vector3, left: Vector3, verticalFovDeg: Double, aspect: Double): List<Vector3> {
        val halfHeight = tan(Math.toRadians(verticalFovDeg / 2))
        val halfWidth = halfHeight * aspect
        val right = -left
        return (0 until DOWN).flatMap { row ->
            val sy = (1 - (2 * row + 1.0) / DOWN) * halfHeight
            (0 until ACROSS).map { col ->
                val sx = ((2 * col + 1.0) / ACROSS - 1) * halfWidth
                (forward + right * sx + up * sy).normalized()
            }
        }
    }
}

/**
 * Turns rays into per-column heights (ADR-0001, height grid). Each ray tells only about the columns it crossed before its end and the
 * block it ended on, so nothing behind the first thing it met can reach the result. One surface per column: no ceilings or overhangs.
 */
object HeightColumns {
    /** Empty space is counted up to this far before a hit, so the float error of a hit point never counts the hit block as empty. */
    private const val END_MARGIN = 1e-4

    /** Float slack in rounding to whole blocks, so a face exactly on a block boundary rounds to that boundary. */
    private const val EPS = 1e-6

    /** The highest top and lower bound seen, and the lowest upper bound. */
    private class Bounds {
        private var top: Int? = null
        private var atLeast: Int? = null
        private var atMost: Int? = null

        fun top(y: Int) {
            top = maxOf(top ?: y, y)
        }

        fun atLeast(y: Int) {
            atLeast = maxOf(atLeast ?: y, y)
        }

        fun atMost(y: Int) {
            atMost = minOf(atMost ?: y, y)
        }

        fun freeze() = ColumnHeights(top, atLeast, atMost)
    }

    /** [feetY] is the y of the feet block, so the top of the block the agent stands on is 0. */
    fun accumulate(rays: Iterable<RaySample>, feetY: Int): Map<BlockColumn, ColumnHeights> {
        val bounds = HashMap<BlockColumn, Bounds>()
        fun at(column: BlockColumn) = bounds.getOrPut(column, ::Bounds)
        for (ray in rays) {
            val face = ray.face
            val hitColumn = face?.let { columnHit(ray.end, it) }
            val sideHit = face != null && face.dy == 0
            crossColumns(ray) { column, lowestY ->
                // A side face is on the hit column's edge: the ray never crossed that column's air, whatever the float error says.
                if (!(sideHit && column == hitColumn)) at(column).atMost(floor(lowestY - feetY + EPS).toInt())
            }
            if (face == null || hitColumn == null) continue
            val y = ray.end.y - feetY
            // An up face rounds to the nearest whole block, half a block down: a slab or a carpet is the level it sits on.
            if (face == Face.UP) at(hitColumn).top(ceil(y - 0.5 - EPS).toInt())
            else if (sideHit) at(hitColumn).atLeast(ceil(y - EPS).toInt())
        }
        return bounds.mapValues { it.value.freeze() }
    }

    /** The column of the block whose face holds [point]: a hair behind the face, against its normal. */
    private fun columnHit(point: Vector3, face: Face) =
        BlockColumn(floor(point.x - face.dx * END_MARGIN).toInt(), floor(point.z - face.dz * END_MARGIN).toInt())

    /** Every column the ray's empty part crosses, seen from above, with the lowest height of the ray inside it. */
    private inline fun crossColumns(ray: RaySample, visit: (BlockColumn, Double) -> Unit) {
        val reach = (if (ray.face == null) ray.length else ray.length - END_MARGIN).coerceAtLeast(0.0)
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
            visit(BlockColumn(x, z), min(oy + dy * entered, oy + dy * leaves))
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
