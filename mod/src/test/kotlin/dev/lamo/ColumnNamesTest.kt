package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.math.sqrt
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** What names a grid cell (ADR-0030): the rays' highest end in the column on a block or fluid with a display name. */
class ColumnNamesTest {
    /** Block names by position: one is not a display name, and one is null, as for a block the game does not draw. */
    private val vocabulary = listOf("Grass Block", "Stone", "Short Grass", "Oak Leaves", "Dirt", null, "Stone 5")

    /** Asking for the name of an entity is a failure: entities never name a column. */
    private fun nameOf(stop: Stop): String? =
        when (stop) {
            is Stop.Block -> vocabulary[Math.floorMod(stop.x * 31 + stop.y * 7 + stop.z, vocabulary.size)]
            is Stop.Fluid -> if (stop.kind == FluidKind.LAVA) "Lava" else "Water"
            is Stop.Entity -> error("asked for the name of an entity")
        }

    private fun range(min: Double, max: Double) = doubles().min(min).max(max)

    /**
     * A ray of any kind of end in a three by three block area. Its direction only matters for the height where it ended. Level rays make equal heights common.
     */
    private val rays =
        composite<RaySample> { tc: TestCase ->
            val level = tc.draw(booleans())
            val dy = if (level) 0.0 else tc.draw(range(-1.0, 1.0))
            val direction = Vector3(sqrt(1 - dy * dy), dy, 0.0)
            val eye = Vector3(0.5, tc.draw(integers().min(-2).max(2)).toDouble(), 0.5)
            val length = tc.draw(range(0.0, 12.0))
            val x = tc.draw(integers().min(0).max(2))
            val y = tc.draw(integers().min(0).max(2))
            val z = tc.draw(integers().min(0).max(2))
            when (tc.draw(integers().min(0).max(4))) {
                0 -> RaySample(eye, direction, length, RayEnd.Block(x, y, z, tc.draw(sampledFrom(Face.entries)), null, false), Stop.Block(x, y, z))
                1 -> RaySample(eye, direction, length, RayEnd.NotGround, Stop.Fluid(tc.draw(sampledFrom(FluidKind.entries)), x, y, z))
                2 -> RaySample(eye, direction, length, RayEnd.NotGround, Stop.Entity(0))
                3 -> RaySample(eye, direction, length, RayEnd.Clear)
                else -> RaySample(eye, direction, 0.0, RayEnd.NotGround, Stop.Block(x, y, z))
            }
        }

    @HegelTest
    fun aColumnIsNamedByTheHighestRayEndOnANamedBlockOrFluid(tc: TestCase) {
        val rays = tc.draw(lists(rays).maxSize(60), "rays")
        val ends = rays.mapNotNull { ray ->
            val stop = ray.stop
            val column =
                when {
                    stop is Stop.Block && ray.end is RayEnd.Block && ray.end.face.dy >= 0 -> BlockColumn(stop.x, stop.z)
                    stop is Stop.Fluid -> BlockColumn(stop.x, stop.z)
                    else -> return@mapNotNull null
                }
            val name = nameOf(stop)?.takeIf(Sight::isName) ?: return@mapNotNull null
            Triple(column, ray.eye.y + ray.direction.y * ray.length, ColumnNames.Top(name, fluid = stop is Stop.Fluid))
        }
        val names = ColumnNames.topNames(rays, ::nameOf)
        assertEquals(ends.map { it.first }.toSet(), names.keys, "a column is named exactly when a ray ended in it on something with a display name")
        for ((column, name) in names) {
            val here = ends.filter { it.first == column }
            val top = here.maxOf { it.second }
            assertTrue(here.any { it.third == name && it.second == top }, "${name.name} is not what the highest ray ended on in $column")
        }
    }

    @HegelTest
    fun entitiesAndRaysThatMetNothingNameNothingWhateverTheOrder(tc: TestCase) {
        val rays = tc.draw(lists(rays).maxSize(60), "rays")
        val turn = tc.draw(integers().min(0).max(60), "turn")
        val names = ColumnNames.topNames(rays, ::nameOf)
        val onlyBlocksAndFluids = rays.filter { it.stop != null && it.stop !is Stop.Entity }
        assertEquals(names, ColumnNames.topNames(onlyBlocksAndFluids, ::nameOf))
        val shuffled = rays.drop(turn) + rays.take(turn)
        assertEquals(names, ColumnNames.topNames(shuffled.reversed(), ::nameOf))
    }

    /**
     * Flat grass with a lava pool three blocks ahead of the centre and, two ahead one row over, a block the game does not draw, seen from a standing player's
     * eye.
     */
    @Test
    fun theRealCasterNamesLavaAndLeavesAnUndrawnBlockUnnamed() {
        val full = HeightColumnsTest.Kind.FULL.view
        val world = VoxelWorld { x, y, z ->
            when {
                y == -1 && x == 0 && z == 3 -> BlockView(emptyList(), emptyList(), FluidView(FluidKind.LAVA, 0.875))
                y == 0 && x == 1 && z == 2 -> full
                y == -1 -> full
                else -> BlockView.EMPTY
            }
        }
        val barrier = Stop.Block(1, 0, 2)
        val pose = HeightColumnsTest.Pose(Vector3(0.5, 1.62, 0.5), 0.0, 40.0, 90.0)
        val rays = pose.directions().map { RayCaster.cast(world, emptyList(), pose.eye, it, 12.0) }
        val names = ColumnNames.topNames(rays) { stop -> if (stop == barrier) null else if (stop is Stop.Fluid) "Lava" else "Grass Block" }
        val report = HeightGrid.report(HeightColumns.accumulate(rays, 0, pose.eye.y), names, BlockColumn(0, 0), 0.0)
        assertTrue(rays.any { it.stop == barrier }, "the rays meet the block that is not named")
        assertEquals(listOf("Grass Block", "Grass Block", "Lava", "Grass Block", "Grass Block"), report.names[2].drop(1).take(5))
        assertNull(report.names[1][2])
        // The lava cell, seen from above, is its name alone with names on; with names off it is the heights-only text it always was.
        assertEquals(listOf(false, false, true, false, false), report.fluid[2].drop(1).take(5))
        val onWire = { names: Boolean -> (report.wire(names)["rows"] as List<*>)[2] as List<*> }
        assertNull(onWire(true)[2])
        assertEquals(report.rows[2][3], onWire(false)[2])
        assertEquals(report.rows[2].drop(1).take(5).filterIndexed { i, _ -> i != 2 }, onWire(true).filterIndexed { i, _ -> i != 2 })
    }

    /**
     * A tunnel: a floor with a lava pool three blocks ahead and a ceiling over all of it, seen from low under the ceiling. The rays meet the ceiling from
     * below.
     */
    @Test
    fun aCeilingSeenFromBelowNamesNoColumnAndTheLavaUnderItStillReadsLava() {
        val full = HeightColumnsTest.Kind.FULL.view
        val world = VoxelWorld { x, y, z ->
            when {
                y == -1 && x == 0 && z == 3 -> BlockView(emptyList(), emptyList(), FluidView(FluidKind.LAVA, 0.875))
                y == -1 -> full
                y == 1 && x in -3..3 && z in 0..8 -> full
                else -> BlockView.EMPTY
            }
        }
        val pose = HeightColumnsTest.Pose(Vector3(0.5, 0.62, 0.5), 0.0, -10.0, 90.0)
        val rays = pose.directions().map { RayCaster.cast(world, emptyList(), pose.eye, it, 12.0) }
        assertTrue(rays.any { (it.end as? RayEnd.Block)?.face == Face.DOWN }, "the rays meet the ceiling from below")
        val names = ColumnNames.topNames(rays) { stop -> if (stop is Stop.Fluid) "Lava" else if ((stop as Stop.Block).y == 1) "Stone" else "Grass Block" }
        val report = HeightGrid.report(HeightColumns.accumulate(rays, 0, pose.eye.y), names, BlockColumn(0, 0), 0.0)
        assertEquals(listOf("Grass Block", "Grass Block", "Lava", "Grass Block", "Grass Block"), report.names[2].drop(1).take(5))
    }
}
