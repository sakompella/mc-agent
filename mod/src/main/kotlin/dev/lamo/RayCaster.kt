package dev.lamo

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt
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

    /** What this block space is to a pick that passes through fluids. */
    val withoutFluid
        get() = if (fluid == null) this else BlockView(drawn, collision, null, occludes)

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
        val dx = p.x - centre.x
        val dy = p.y - centre.y
        val dz = p.z - centre.z
        val k = 1.0 / sqrt(dx * dx + dy * dy + dz * dz)
        return Vector3(dx * k, dy * k, dz * k)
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

    fun cast(world: VoxelWorld, entities: List<Box>, eye: Vector3, direction: Vector3, length: Double): RaySample =
        Ray(eye, direction).cast(world, entities, length)

    /**
     * One ray's walk. Every block space of a frame's reads goes through [enters] and the offers, so they keep their answers in fields instead of allocating:
     * [enters] leaves where the ray enters a box in `t` and `face`, and the offers keep the nearest thing met in the current block space.
     */
    private class Ray(private val eye: Vector3, private val direction: Vector3) {
        private var t = 0.0
        private var face: Face? = null

        private var slabEnter = 0.0
        private var slabLeave = 0.0
        private var slabFace: Face? = null

        private var bestT = 0.0
        private var bestEnd: RayEnd = RayEnd.Clear
        private var bestStop: Stop? = null

        fun cast(world: VoxelWorld, entities: List<Box>, length: Double): RaySample {
            val entity = nearestEntity(entities)
            val entityT = t
            if (entity >= 0 && entityT == 0.0) return RaySample(eye, direction, 0.0, RayEnd.NotGround, Stop.Entity(entity))
            val limit = min(length, if (entity >= 0) entityT else Double.POSITIVE_INFINITY)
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
                val view = world.at(x, y, z)
                bestStop = null
                offerDrawn(view, x, y, z)
                offerFluid(view, x, y, z, entered, leaves, own)
                val stop = bestStop
                if (stop != null && bestT <= limit) return RaySample(eye, direction, bestT, bestEnd, stop)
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
            return if (entity >= 0 && entityT <= length) RaySample(eye, direction, entityT, RayEnd.NotGround, Stop.Entity(entity))
            else RaySample(eye, direction, length, RayEnd.Clear)
        }

        /** The index of the first of [entities] the ray enters, -1 for none, leaving where it enters it in `t`. Of boxes entered at once, the first listed. */
        private fun nearestEntity(entities: List<Box>): Int {
            var nearest = -1
            var nearestT = 0.0
            for (i in entities.indices) {
                val box = entities[i]
                if (enters(box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ) && (nearest < 0 || nearestT.compareTo(t) > 0)) {
                    nearest = i
                    nearestT = t
                }
            }
            t = nearestT
            return nearest
        }

        /** Whether something met at [at] is nearer than the nearest so far. A block and a fluid's edge at the same point: the block is what is seen there. */
        private fun nearer(at: Double, notGround: Boolean) = bestStop == null || at < bestT - if (notGround) SLACK else 0.0

        private fun take(at: Double, end: RayEnd, stop: Stop) {
            bestT = at
            bestEnd = end
            bestStop = stop
        }

        private fun offerDrawn(view: BlockView, x: Int, y: Int, z: Int) {
            val bx = x.toDouble()
            val by = y.toDouble()
            val bz = z.toDouble()
            val drawn = view.drawn
            for (i in drawn.indices) {
                val box = drawn[i]
                if (!enters(box.minX + bx, box.minY + by, box.minZ + bz, box.maxX + bx, box.maxY + by, box.maxZ + bz)) continue
                val at = t
                val seen = face
                if (seen == null) {
                    // From inside a drawn shape nothing can be seen, so the ray stops at once and tells nothing.
                    if (nearer(0.0, notGround = true)) take(0.0, RayEnd.NotGround, Stop.Block(x, y, z))
                } else if (nearer(at, notGround = false)) {
                    val surface = if (seen != Face.DOWN && collides(view.collision, bx, by, bz, seen, at)) eye.y + direction.y * at else null
                    take(at, RayEnd.Block(x, y, z, seen, surface, view.airBoundsSafe), Stop.Block(x, y, z))
                }
            }
        }

        /** Whether a collision face coincides with the face [seen] at [at]. Fence collision tops above their drawn tops do not. */
        private fun collides(collision: List<Box>, bx: Double, by: Double, bz: Double, seen: Face, at: Double): Boolean {
            for (i in collision.indices) {
                val box = collision[i]
                if (enters(box.minX + bx, box.minY + by, box.minZ + bz, box.maxX + bx, box.maxY + by, box.maxZ + bz) && face == seen && abs(t - at) <= SLACK) {
                    return true
                }
            }
            return false
        }

        private fun offerFluid(view: BlockView, x: Int, y: Int, z: Int, entered: Double, leaves: Double, own: FluidKind?) {
            val fluid = view.fluid
            if (own != null) {
                offerOwnFluid(fluid, x, y, z, entered, leaves, own)
            } else if (fluid != null) {
                val bx = x.toDouble()
                val by = y.toDouble()
                val bz = z.toDouble()
                if (enters(0.0 + bx, 0.0 + by, 0.0 + bz, 1.0 + bx, fluid.surface + by, 1.0 + bz)) {
                    val at = max(t, 0.0)
                    if (nearer(at, notGround = true)) take(at, RayEnd.NotGround, Stop.Fluid(fluid.kind, x, y, z))
                }
            }
        }

        /**
         * A block space crossed by a ray that started inside the fluid [own]. The ray enters it across a shared face, so its entry is on the fluid's surface at
         * most. What is seen where it leaves is its surface, or the other fluid that borders it.
         */
        private fun offerOwnFluid(fluid: FluidView?, x: Int, y: Int, z: Int, entered: Double, leaves: Double, own: FluidKind) {
            if (fluid == null || fluid.kind != own || eye.y + direction.y * entered > y + fluid.surface + SLACK) {
                if (nearer(entered, notGround = true)) take(entered, RayEnd.NotGround, Stop.Fluid(fluid?.kind ?: own, x, y, z))
            } else if (direction.y > 0) {
                val surface = (y + fluid.surface - eye.y) / direction.y
                val at = max(surface, entered)
                if (surface < leaves && nearer(at, notGround = true)) take(at, RayEnd.NotGround, Stop.Fluid(own, x, y, z))
            }
        }

        /**
         * Whether the ray enters the box, leaving where in `t` and through which face in `face`. A ray that starts inside gets distance 0 and no face. A ray
         * that only grazes an edge or a face misses. Of slabs entered at the same distance, the face is the first of x, y and z.
         */
        private fun enters(minX: Double, minY: Double, minZ: Double, maxX: Double, maxY: Double, maxZ: Double): Boolean {
            if (!slab(eye.x, direction.x, minX, maxX, Face.WEST, Face.EAST)) return false
            val xEnter = slabEnter
            val xLeave = slabLeave
            val xFace = slabFace
            if (!slab(eye.y, direction.y, minY, maxY, Face.DOWN, Face.UP)) return false
            val yEnter = slabEnter
            val yLeave = slabLeave
            val yFace = slabFace
            if (!slab(eye.z, direction.z, minZ, maxZ, Face.NORTH, Face.SOUTH)) return false
            var enter = slabEnter
            var enterFace = slabFace
            if (yEnter.compareTo(enter) >= 0) {
                enter = yEnter
                enterFace = yFace
            }
            if (xEnter.compareTo(enter) >= 0) {
                enter = xEnter
                enterFace = xFace
            }
            val far = min(xLeave, min(yLeave, slabLeave))
            if (enter >= far || far <= 0) return false
            if (enter <= 0) {
                t = 0.0
                face = null
            } else {
                t = enter
                face = enterFace
            }
            return true
        }

        /**
         * Where the ray is between two parallel planes of a box, in `slabEnter` and `slabLeave`, and the face it enters by, in `slabFace`. A ray parallel to
         * them is between them always or never: false.
         */
        private fun slab(o: Double, d: Double, low: Double, high: Double, lowFace: Face, highFace: Face): Boolean {
            if (abs(d) < EPS) {
                if (o <= low || o >= high) return false
                slabEnter = Double.NEGATIVE_INFINITY
                slabLeave = Double.POSITIVE_INFINITY
                slabFace = null
                return true
            }
            val t1 = (low - o) / d
            val t2 = (high - o) / d
            slabEnter = min(t1, t2)
            slabLeave = max(t1, t2)
            slabFace = if (d > 0) lowFace else highFace
            return true
        }
    }

    private fun stepOf(direction: Double) = if (direction > 0) 1 else -1

    private fun delta(v: Double) = if (v == 0.0) Double.POSITIVE_INFINITY else 1 / abs(v)

    private fun first(o: Double, v: Double, cell: Int) =
        when {
            v > 0 -> (cell + 1 - o) / v
            v < 0 -> (o - cell) / -v
            else -> Double.POSITIVE_INFINITY
        }
}
