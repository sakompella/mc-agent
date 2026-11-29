package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.math.abs
import kotlin.math.sqrt
import org.joml.Matrix4d
import org.joml.Vector3d
import org.junit.jupiter.api.Assertions.assertEquals

/**
 * The caster gives bit for bit what [ReferenceRayCaster] gives, on small worlds whose faces, eyes and directions often meet exactly: block shapes and entity
 * boxes on sixteenths, eyes on them too, and directions along axes and diagonals. A change to what the caster gives on purpose deletes this test and the
 * reference with it.
 */
class RayCasterEquivalenceTest {
    private fun sixteenths(min: Int, max: Int) = integers().min(min * SIXTEENTHS).max(max * SIXTEENTHS).map { it / SIXTEENTHS.toDouble() }

    private val boxes =
        composite<Box> { tc: TestCase ->
            val a = List(3) { tc.draw(sixteenths(0, 1)) }
            val b = List(3) { tc.draw(sixteenths(0, 1)) }
            Box(minOf(a[0], b[0]), minOf(a[1], b[1]), minOf(a[2], b[2]), maxOf(a[0], b[0]), maxOf(a[1], b[1]), maxOf(a[2], b[2]))
        }

    private val views =
        composite<BlockView> { tc: TestCase ->
            val drawn = tc.draw(lists(boxes).maxSize(3))
            val collision = if (tc.draw(booleans())) drawn else tc.draw(lists(boxes).maxSize(2))
            val fluid = if (tc.draw(booleans())) FluidView(tc.draw(sampledFrom(FluidKind.entries)), tc.draw(sixteenths(0, 1))) else null
            BlockView(drawn, collision, fluid)
        }

    /** Anywhere, or on a sixteenth, where faces and cell edges are. */
    private fun coordinate(tc: TestCase) =
        if (tc.draw(booleans())) tc.draw(sixteenths(-RADIUS, RADIUS)) else tc.draw(doubles().min(-RADIUS.toDouble()).max(RADIUS.toDouble()))

    private fun direction(tc: TestCase): Vector3 {
        val special = listOf(-1.0, 0.0, 1.0)
        val parts =
            if (tc.draw(booleans())) List(3) { tc.draw(sampledFrom(special)) }
            else List(3) { if (tc.draw(booleans())) 0.0 else tc.draw(doubles().min(-1.0).max(1.0)) }
        val length = sqrt(parts.sumOf { it * it })
        tc.assume(length > 1e-3)
        return Vector3(parts[0] / length, parts[1] / length, parts[2] / length)
    }

    @HegelTest(testCases = 1000)
    fun castsAsTheReferenceDoes(tc: TestCase) {
        val palette = listOf(BlockView.EMPTY) + tc.draw(lists(views).minSize(1).maxSize(PALETTE), "palette")
        val picks = tc.draw(lists(integers().min(0).max(2 * PALETTE)).minSize(SIDE * SIDE * SIDE).maxSize(SIDE * SIDE * SIDE), "picks")
        // Half the block spaces are empty, the rest from the palette.
        val world = VoxelWorld { x, y, z ->
            if (maxOf(abs(x), abs(y), abs(z)) > RADIUS) BlockView.EMPTY
            else palette.getOrNull(picks[((x + RADIUS) * SIDE + y + RADIUS) * SIDE + z + RADIUS] - PALETTE) ?: BlockView.EMPTY
        }
        val entities =
            tc.draw(lists(boxes).maxSize(3)).map { box ->
                val at = List(3) { tc.draw(integers().min(-RADIUS).max(RADIUS)).toDouble() }
                box.moved(at[0], at[1], at[2])
            }
        val eye = Vector3(coordinate(tc), coordinate(tc), coordinate(tc))
        val direction = direction(tc)
        val length = tc.draw(doubles().min(0.0).max(2.0 * RADIUS))
        assertEquals(
            described(ReferenceRayCaster.cast(world, entities, eye, direction, length)),
            described(RayCaster.cast(world, entities, eye, direction, length)),
        )
    }

    @HegelTest(testCases = 300)
    fun directionsAsBeforeTheyStoppedAllocating(tc: TestCase) {
        val inverse =
            Matrix4d()
                .perspective(Math.toRadians(tc.draw(doubles().min(30.0).max(110.0))), tc.draw(doubles().min(0.5).max(3.0)), 0.05, 1000.0)
                .rotateX(Math.toRadians(tc.draw(doubles().min(-90.0).max(90.0))))
                .rotateY(Math.toRadians(tc.draw(doubles().min(-180.0).max(180.0))))
                .translate(tc.draw(doubles().min(-1.0).max(1.0)), tc.draw(doubles().min(-1.0).max(1.0)), tc.draw(doubles().min(-1.0).max(1.0)))
                .invert()
        val centre = ScreenRays.centre(inverse)
        val x = tc.draw(doubles().min(-1.0).max(1.0))
        val y = tc.draw(doubles().min(-1.0).max(1.0))
        val p = inverse.transformProject(Vector3d(x, y, 0.5))
        assertEquals((Vector3(p.x, p.y, p.z) - centre).normalized(), ScreenRays.direction(inverse, centre, x, y))
    }

    /** Everything a sample holds, its doubles as their bits. */
    private fun described(sample: RaySample): List<Any?> {
        val end = sample.end
        val block = if (end is RayEnd.Block) listOf(end.x, end.y, end.z, end.face, end.surfaceY?.toRawBits(), end.airBoundsSafe) else listOf(end)
        return listOf(sample.eye, sample.direction, sample.length.toRawBits(), sample.stop) + block
    }

    private companion object {
        const val RADIUS = 3
        const val SIDE = 2 * RADIUS + 1
        const val PALETTE = 6
        const val SIXTEENTHS = 16
    }
}
