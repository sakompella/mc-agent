package dev.lamo

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import org.joml.Matrix4dc
import org.joml.Vector3d
import org.joml.Vector4d

/** An axis-aligned box, in world space or in a block's own space (0 to 1), in blocks. */
data class Box(val minX: Double, val minY: Double, val minZ: Double, val maxX: Double, val maxY: Double, val maxZ: Double) {
    fun moved(x: Double, y: Double, z: Double) = Box(minX + x, minY + y, minZ + z, maxX + x, maxY + y, maxZ + z)

    fun centre() = Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2)

    fun inflated(by: Double) = Box(minX - by, minY - by, minZ - by, maxX + by, maxY + by, maxZ + by)
}

enum class FluidKind {
    WATER,
    LAVA,
}

/** A fluid in a block space, whose surface is [surface] above the bottom of the space (0 to 1). */
class FluidView(val kind: FluidKind, val surface: Double)

/**
 * Drawn and colliding boxes in a block's own space. Only the face at the first drawn hit may supply height evidence. [occludes] is the block state's own
 * canOcclude, which [sightBlocker] reads together with the collision shape.
 */
class BlockView(val drawn: List<Box>, val collision: List<Box>, val fluid: FluidView?, val occludes: Boolean = false) {
    val collisionTops
        get() = collision.map { it.maxY }

    /** Empty-space bounds support full cubes and full-width half-block slabs, not unseen parts of other shapes. */
    val airBoundsSafe =
        drawn == collision &&
            drawn.size == 1 &&
            drawn.single().let { shape ->
                shape.minX == 0.0 &&
                    shape.maxX == 1.0 &&
                    shape.minZ == 0.0 &&
                    shape.maxZ == 1.0 &&
                    ((shape.minY == 0.0 && (shape.maxY == 0.5 || shape.maxY == 1.0)) || (shape.minY == 0.5 && shape.maxY == 1.0))
            }

    /**
     * What this block space is to a line of sight: its drawn shape if the block [occludes] or has a collision shape, nothing otherwise. The conservative side:
     * canOcclude is a light and face-culling flag, and blocks drawn solid can lack it (doors, trapdoors, cauldrons). Only blocks with neither, and fluids, let
     * sight through. Glass and leaves have collision, so they hide: an omission is allowed.
     */
    val sightBlocker: BlockView by lazy { if (occludes || collision.isNotEmpty()) BlockView(drawn, collision, null) else EMPTY }

    companion object {
        val EMPTY = BlockView(emptyList(), emptyList(), null)
    }
}

fun interface VoxelWorld {
    fun at(x: Int, y: Int, z: Int): BlockView
}

/** The screen points the height grid's rays go through, and the rays through a screen point. */
object ScreenRays {
    const val ACROSS = 64
    const val DOWN = 36

    /** Centres of an [ACROSS] by [DOWN] grid spread evenly over the screen, row by row from the top left, in normalized device coordinates. */
    val POINTS: List<Pair<Double, Double>> =
        (0 until DOWN).flatMap { row ->
            val y = 1 - (2 * row + 1.0) / DOWN
            (0 until ACROSS).map { col -> (2 * col + 1.0) / ACROSS - 1 to y }
        }

    fun visibleDirections(directions: List<Vector3>, mask: ScreenMask): List<Vector3> {
        require(directions.size == POINTS.size)
        return directions.filterIndexed { i, _ -> !mask.covers(POINTS[i]) }
    }

    /** The centre of a perspective projection: the point it sends to w = 0 on the depth axis. */
    fun centre(inverse: Matrix4dc): Vector3 {
        val centre = inverse.transform(Vector4d(0.0, 0.0, 1.0, 0.0))
        return Vector3(centre.x / centre.w, centre.y / centre.w, centre.z / centre.w)
    }

    /** The unit direction of the ray from [centre] through the screen point ([x], [y]), in normalized device coordinates. */
    fun direction(inverse: Matrix4dc, centre: Vector3, x: Double, y: Double): Vector3 {
        // Depth 0.5 is in front of the near plane whether the depth range is -1..1 or 0..1.
        val p = inverse.transformProject(Vector3d(x, y, 0.5))
        return (Vector3(p.x, p.y, p.z) - centre).normalized()
    }
}

/** What stopped a ray: the block space whose drawn shape it met, a fluid it met or left, or an entity by its index in the list cast against. */
sealed interface Stop {
    data class Block(val x: Int, val y: Int, val z: Int) : Stop

    /** A fluid, and the block space where the ray met it, which places it in a column without float trouble at a column's edge. */
    data class Fluid(val kind: FluidKind, val x: Int, val y: Int, val z: Int) : Stop

    data class Entity(val index: Int) : Stop
}

/**
 * Casts one ray the way the game picks with the crosshair: block by block, it stops at the first drawn block shape or fluid surface it meets, and at the first
 * entity box. A ray that starts inside a fluid passes through that fluid, which the game does not draw from inside, and stops where it leaves it: at its
 * surface or at whatever borders it.
 */
object RayCaster {
    private const val EPS = 1e-9

    /** Float slack for a point on a shared face or surface. */
    private const val SLACK = 1e-6

    fun cast(world: VoxelWorld, entities: List<Box>, eye: Vector3, direction: Vector3, length: Double): RaySample {
        val entity = entities.withIndex().mapNotNull { (i, box) -> entry(box, eye, direction)?.let { it.first to i } }.minByOrNull { it.first }
        if (entity?.first == 0.0) return RaySample(eye, direction, 0.0, RayEnd.NotGround, Stop.Entity(entity.second))
        val limit = min(length, entity?.first ?: Double.POSITIVE_INFINITY)
        var x = floor(eye.x).toInt()
        var y = floor(eye.y).toInt()
        var z = floor(eye.z).toInt()
        val own = world.at(x, y, z).fluid?.takeIf { eye.y < y + it.surface }?.kind
        val stepX = stepOf(direction.x)
        val stepY = stepOf(direction.y)
        val stepZ = stepOf(direction.z)
        val deltaX = delta(direction.x)
        val deltaY = delta(direction.y)
        val deltaZ = delta(direction.z)
        var nextX = first(eye.x, direction.x, x)
        var nextY = first(eye.y, direction.y, y)
        var nextZ = first(eye.z, direction.z, z)
        var entered = 0.0
        while (entered <= limit) {
            val leaves = min(nextX, min(nextY, nextZ))
            val hit = hitIn(Crossing(world.at(x, y, z), x, y, z, entered, leaves), eye, direction, own)
            if (hit != null && hit.distance <= limit) return RaySample(eye, direction, hit.distance, hit.end, hit.stop)
            entered = leaves
            when (leaves) {
                nextX -> {
                    x += stepX
                    nextX += deltaX
                }
                nextY -> {
                    y += stepY
                    nextY += deltaY
                }
                else -> {
                    z += stepZ
                    nextZ += deltaZ
                }
            }
        }
        return if (entity != null && entity.first <= length) RaySample(eye, direction, entity.first, RayEnd.NotGround, Stop.Entity(entity.second))
        else RaySample(eye, direction, length, RayEnd.Clear)
    }

    private fun stepOf(direction: Double) = if (direction > 0) 1 else -1

    private class Hit(val distance: Double, val end: RayEnd, val stop: Stop)

    /** The block space [view] at [x], [y], [z], which the ray crosses from [entered] to [leaves]. */
    private class Crossing(val view: BlockView, val x: Int, val y: Int, val z: Int, val entered: Double, val leaves: Double)

    /** The nearest thing offered so far. A block and a fluid's edge at the same point: the block is what is seen there. */
    private class Nearest {
        var best: Hit? = null

        fun offer(t: Double, end: RayEnd, stop: Stop) {
            val current = best
            if (current == null || t < current.distance - (if (end == RayEnd.NotGround) SLACK else 0.0)) best = Hit(t, end, stop)
        }
    }

    /** The nearest thing the ray meets in the block space of [cell]. */
    private fun hitIn(cell: Crossing, eye: Vector3, direction: Vector3, own: FluidKind?): Hit? {
        val nearest = Nearest()
        offerDrawn(cell, eye, direction, nearest)
        offerFluid(cell, eye, direction, own, nearest)
        return nearest.best
    }

    private fun offerDrawn(cell: Crossing, eye: Vector3, direction: Vector3, nearest: Nearest) {
        val view = cell.view
        val x = cell.x
        val y = cell.y
        val z = cell.z
        for (box in view.drawn) {
            val (t, face) = entry(box.moved(x.toDouble(), y.toDouble(), z.toDouble()), eye, direction) ?: continue
            // From inside a drawn shape nothing can be seen, so the ray stops at once and tells nothing.
            if (face == null) {
                nearest.offer(0.0, RayEnd.NotGround, Stop.Block(x, y, z))
            } else {
                // A collision face must coincide with the face actually seen. Fence collision tops above their drawn tops do not.
                val colliding =
                    view.collision.any { shape ->
                        val collisionHit = entry(shape.moved(x.toDouble(), y.toDouble(), z.toDouble()), eye, direction)
                        collisionHit != null && collisionHit.second == face && abs(collisionHit.first - t) <= SLACK
                    }
                val surface = if (colliding && face != Face.DOWN) eye.y + direction.y * t else null
                nearest.offer(t, RayEnd.Block(x, y, z, face, surface, view.airBoundsSafe), Stop.Block(x, y, z))
            }
        }
    }

    private fun offerFluid(cell: Crossing, eye: Vector3, direction: Vector3, own: FluidKind?, nearest: Nearest) {
        val x = cell.x
        val y = cell.y
        val z = cell.z
        val fluid = cell.view.fluid
        if (own != null) {
            // The ray enters a block space of its own fluid across a shared face, so its entry is on the fluid's surface at most.
            // What is seen where it leaves is its surface, or the other fluid that borders it.
            if (fluid == null || fluid.kind != own || eye.y + direction.y * cell.entered > y + fluid.surface + SLACK) {
                nearest.offer(cell.entered, RayEnd.NotGround, Stop.Fluid(fluid?.kind ?: own, x, y, z))
            } else if (direction.y > 0) {
                val surface = (y + fluid.surface - eye.y) / direction.y
                if (surface < cell.leaves) nearest.offer(max(surface, cell.entered), RayEnd.NotGround, Stop.Fluid(own, x, y, z))
            }
        } else if (fluid != null) {
            entry(Box(0.0, 0.0, 0.0, 1.0, fluid.surface, 1.0).moved(x.toDouble(), y.toDouble(), z.toDouble()), eye, direction)?.let {
                nearest.offer(max(it.first, 0.0), RayEnd.NotGround, Stop.Fluid(fluid.kind, x, y, z))
            }
        }
    }

    /**
     * Where the ray enters [box] and through which face, or null when it misses. A ray that starts inside gets distance 0 and no face. A ray that only grazes
     * an edge or a face misses.
     */
    internal fun entry(box: Box, eye: Vector3, direction: Vector3): Pair<Double, Face?>? {
        val x = Slab.of(eye.x, direction.x, box.minX, box.maxX, Face.WEST, Face.EAST) ?: return null
        val y = Slab.of(eye.y, direction.y, box.minY, box.maxY, Face.DOWN, Face.UP) ?: return null
        val z = Slab.of(eye.z, direction.z, box.minZ, box.maxZ, Face.NORTH, Face.SOUTH) ?: return null
        val enter = maxOf(x, y, z, compareBy { it.enter })
        val far = min(x.leave, min(y.leave, z.leave))
        if (enter.enter >= far || far <= 0) return null
        return if (enter.enter <= 0) 0.0 to null else enter.enter to enter.face
    }

    /** Where a ray is between two parallel planes of a box, and the face it enters by. A ray parallel to them is between them always or never. */
    private class Slab(val enter: Double, val leave: Double, val face: Face?) {
        companion object {
            fun of(o: Double, d: Double, low: Double, high: Double, lowFace: Face, highFace: Face): Slab? {
                if (abs(d) < EPS) return if (o <= low || o >= high) null else Slab(Double.NEGATIVE_INFINITY, Double.POSITIVE_INFINITY, null)
                val t1 = (low - o) / d
                val t2 = (high - o) / d
                return Slab(min(t1, t2), max(t1, t2), if (d > 0) lowFace else highFace)
            }
        }
    }

    private fun delta(v: Double) = if (v == 0.0) Double.POSITIVE_INFINITY else 1 / abs(v)

    private fun first(o: Double, v: Double, cell: Int) =
        when {
            v > 0 -> (cell + 1 - o) / v
            v < 0 -> (o - cell) / -v
            else -> Double.POSITIVE_INFINITY
        }
}
