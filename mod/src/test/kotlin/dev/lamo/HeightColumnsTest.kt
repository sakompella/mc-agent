package dev.lamo

import net.jqwik.api.Arbitraries
import net.jqwik.api.Arbitrary
import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.Provide
import net.jqwik.api.constraints.DoubleRange
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin

/**
 * The height grid's ray math against a tiny voxel world of its own: a heightmap, where column (x, z) is solid below its top. The agent
 * stands on column (0, 0), whose top is 0, so heights are already relative to the feet block.
 */
class HeightColumnsTest {
    private class Heightmap(private val tops: Map<BlockColumn, Int>) {
        fun top(column: BlockColumn) = tops[column] ?: PIT

        private fun solid(x: Int, y: Int, z: Int) = y < top(BlockColumn(x, z))

        /** The first block face the ray enters within [reach], by stepping through voxels (Amanatides and Woo). */
        fun cast(eye: Vector3, d: Vector3, reach: Double): RaySample {
            var x = floor(eye.x).toInt()
            var y = floor(eye.y).toInt()
            var z = floor(eye.z).toInt()
            check(!solid(x, y, z)) { "the eye is inside a block" }
            fun first(o: Double, v: Double, cell: Int) = when {
                v > 0 -> (cell + 1 - o) / v
                v < 0 -> (cell - o) / v
                else -> Double.POSITIVE_INFINITY
            }
            fun delta(v: Double) = if (v == 0.0) Double.POSITIVE_INFINITY else 1 / kotlin.math.abs(v)
            var nextX = first(eye.x, d.x, x)
            var nextY = first(eye.y, d.y, y)
            var nextZ = first(eye.z, d.z, z)
            while (true) {
                val t = min(nextX, min(nextY, nextZ))
                if (t > reach) return RaySample(eye, d, reach, null)
                val face = when (t) {
                    nextX -> {
                        x += if (d.x > 0) 1 else -1
                        nextX += delta(d.x)
                        if (d.x > 0) Face.WEST else Face.EAST
                    }
                    nextY -> {
                        y += if (d.y > 0) 1 else -1
                        nextY += delta(d.y)
                        if (d.y > 0) Face.DOWN else Face.UP
                    }
                    else -> {
                        z += if (d.z > 0) 1 else -1
                        nextZ += delta(d.z)
                        if (d.z > 0) Face.NORTH else Face.SOUTH
                    }
                }
                if (solid(x, y, z)) return RaySample(eye, d, t, face)
            }
        }

        fun rays(pose: Pose) = ScreenRays.directions(pose.forward, pose.up, pose.left, pose.fov, 16.0 / 9).map { cast(pose.eye, it, REACH) }
    }

    /** A camera in Minecraft's convention: yaw 0 faces +z and grows turning right, positive pitch looks down. */
    class Pose(val eye: Vector3, yawDeg: Double, pitchDeg: Double, val fov: Double) {
        private val yaw = Math.toRadians(yawDeg)
        private val pitch = Math.toRadians(pitchDeg)
        val forward = Vector3(-sin(yaw) * cos(pitch), -sin(pitch), cos(yaw) * cos(pitch))
        val up = Vector3(-sin(yaw) * sin(pitch), cos(pitch), cos(yaw) * sin(pitch))
        val left = Vector3(up.y * forward.z - up.z * forward.y, up.z * forward.x - up.x * forward.z, up.x * forward.y - up.y * forward.x)
    }

    private fun standingAt(x: Double, z: Double) = Vector3(x, EYE_HEIGHT, z)

    @Provide
    fun scenes(): Arbitrary<Map<BlockColumn, Int>> = Arbitraries.integers().between(-4, 4).list().ofSize(SIZE * SIZE).map { tops ->
        tops.withIndex().associate { (i, top) -> BlockColumn(i % SIZE - RADIUS, i / SIZE - RADIUS) to top } + (BlockColumn(0, 0) to 0)
    }

    @Property(tries = 200)
    fun theGridNeverContradictsTheWorld(
        @ForAll("scenes") tops: Map<BlockColumn, Int>,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) x: Double,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) z: Double,
        @ForAll @DoubleRange(min = -180.0, max = 180.0) yaw: Double,
        @ForAll @DoubleRange(min = -30.0, max = 80.0) pitch: Double,
        @ForAll @DoubleRange(min = 30.0, max = 110.0) fov: Double,
    ) {
        val world = Heightmap(tops)
        val columns = HeightColumns.accumulate(world.rays(Pose(standingAt(x, z), yaw, pitch, fov)), feetY = 0)
        for ((column, heights) in columns) {
            val truth = world.top(column)
            heights.top?.let { assertEquals(truth, it, "measured top of $column") }
            heights.atLeast?.let { assertTrue(it <= truth, "lower bound $it of $column above its top $truth") }
            heights.atMost?.let { assertTrue(it >= truth, "upper bound $it of $column below its top $truth") }
        }
    }

    @Property(tries = 200)
    fun aRayTellsOnlyAboutColumnsItCrossedBeforeItsEnd(
        @ForAll("scenes") tops: Map<BlockColumn, Int>,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) x: Double,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) z: Double,
        @ForAll @DoubleRange(min = -180.0, max = 180.0) yaw: Double,
        @ForAll @DoubleRange(min = -30.0, max = 80.0) pitch: Double,
    ) {
        for (ray in Heightmap(tops).rays(Pose(standingAt(x, z), yaw, pitch, 70.0)).filterIndexed { i, _ -> i % 13 == 0 }) {
            for (column in HeightColumns.accumulate(listOf(ray), feetY = 0).keys) {
                assertTrue(touches(ray.eye, ray.end, column), "a ray from ${ray.eye} to ${ray.end} told about $column")
            }
        }
    }

    @Property(tries = 200)
    fun aColumnBehindATallBlockGetsNothing(
        @ForAll("scenes") tops: Map<BlockColumn, Int>,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) x: Double,
        @ForAll @DoubleRange(min = 0.05, max = 0.95) z: Double,
        @ForAll @DoubleRange(min = -25.0, max = 25.0) yaw: Double,
        @ForAll @DoubleRange(min = -20.0, max = 60.0) pitch: Double,
        @ForAll @DoubleRange(min = 50.0, max = 90.0) fov: Double,
    ) {
        val wall = BlockColumn(0, 2)
        val hidden = BlockColumn(0, 3)
        val world = Heightmap(tops + (wall to 40))
        val rays = world.rays(Pose(standingAt(x, z), yaw, pitch, fov))
        val endingAtTheWall = rays.filter { it.face != null && it.face != Face.UP && columnOf(it) == wall }
        assertNull(HeightColumns.accumulate(endingAtTheWall, feetY = 0)[hidden])
        assertNull(HeightColumns.accumulate(rays, feetY = 0)[hidden])
    }

    private fun terrain(top: (BlockColumn) -> Int) = Heightmap((-RADIUS..RADIUS).flatMap { a -> (-RADIUS..RADIUS).map { b -> BlockColumn(a, b) } }.associateWith(top))

    private fun toward(eye: Vector3, x: Double, y: Double, z: Double) = Vector3(x - eye.x, y - eye.y, z - eye.z).normalized()

    @Test
    fun flatGroundInViewIsMeasuredAtZero() {
        val world = terrain { 0 }
        val columns = HeightColumns.accumulate(world.rays(Pose(standingAt(0.5, 0.5), 0.0, 30.0, 70.0)), feetY = 0)
        for (d in 1..5) assertEquals(ColumnHeights(0, null, 0), columns[BlockColumn(0, d)], "$d ahead")
    }

    @Test
    fun aStepUpIsMeasuredOnItsTopAndBoundedByItsSide() {
        val step = BlockColumn(0, 2)
        val world = terrain { if (it.z >= 2) 1 else 0 }
        val eye = standingAt(0.5, 0.5)
        val onTop = world.cast(eye, toward(eye, 0.5, 1.0, 2.5), REACH)
        assertEquals(Face.UP, onTop.face)
        assertEquals(1, HeightColumns.accumulate(listOf(onTop), feetY = 0)[step]?.top)
        val onSide = world.cast(eye, toward(eye, 0.5, 0.5, 2.0), REACH)
        assertEquals(Face.NORTH, onSide.face)
        assertEquals(ColumnHeights(null, 1, null), HeightColumns.accumulate(listOf(onSide), feetY = 0)[step])
    }

    @Test
    fun heightsAreRelativeToTheFeetBlock() {
        val eye = Vector3(0.5, 65.62, 0.5)
        val down = RaySample(eye, toward(eye, 0.5, 63.0, 3.12), 2.62 * kotlin.math.sqrt(2.0), Face.UP)
        val columns = HeightColumns.accumulate(listOf(down), feetY = 64)
        assertEquals(-1, columns[BlockColumn(0, 3)]?.top)
        assertEquals(ColumnHeights(null, null, 0), columns[BlockColumn(0, 1)])
    }

    private fun columnOf(ray: RaySample): BlockColumn {
        val end = ray.end
        val face = ray.face ?: return BlockColumn(floor(end.x).toInt(), floor(end.z).toInt())
        return BlockColumn(floor(end.x - face.dx * 1e-6).toInt(), floor(end.z - face.dz * 1e-6).toInt())
    }

    /** Whether the segment from [a] to [b], seen from above, meets the closed square of [column] (Liang and Barsky). */
    private fun touches(a: Vector3, b: Vector3, column: BlockColumn): Boolean {
        var t0 = 0.0
        var t1 = 1.0
        val dx = b.x - a.x
        val dz = b.z - a.z
        val slack = 1e-9
        for ((p, q) in listOf(-dx to a.x - (column.x - slack), dx to column.x + 1 + slack - a.x, -dz to a.z - (column.z - slack), dz to column.z + 1 + slack - a.z)) {
            if (p == 0.0) {
                if (q < 0) return false
            } else {
                val r = q / p
                if (p < 0) t0 = max(t0, r) else t1 = min(t1, r)
            }
        }
        return t0 <= t1
    }

    private companion object {
        const val REACH = 12.0
        const val EYE_HEIGHT = 1.62
        const val RADIUS = 14
        const val SIZE = 2 * RADIUS + 1

        /** Beyond the scene the world drops away, deeper than any ray reaches. */
        const val PIT = -40
    }
}
