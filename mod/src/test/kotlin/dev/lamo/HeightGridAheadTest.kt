package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * How far ahead the height grid's cells carry heights, seen through the frame's rays at the client's settings (FOV 90, a 640 by 360 GUI with the hotbar and the
 * crosshair masked) over a world that is flat, or flat with a pit. The world is the same in every direction, so nothing here depends on a scene's radius.
 */
class HeightGridAheadTest {
    private val width = 640
    private val height = 360
    private val mask =
        ScreenMask(
            width,
            height,
            listOf(
                ScreenRect(width / 2.0 - 106, height - 66.0, width / 2.0 + 106, height.toDouble()),
                ScreenRect(width / 2.0 - 9, height / 2.0 - 9, width / 2.0 + 9, height / 2.0 + 9),
            ),
        )
    private val ground = HeightColumnsTest.Kind.FULL.view

    private fun flat() = VoxelWorld { _, y, _ -> if (y < 0) ground else BlockView.EMPTY }

    /** Flat but for a pit [depth] deep over the columns [from]..[to] ahead (south, +z) and [halfWidth] either side. */
    private fun pit(from: Int, to: Int, depth: Int, halfWidth: Int) = VoxelWorld { x, y, z ->
        val floor = if (z in from..to && x in -halfWidth..halfWidth) -depth else 0
        if (y < floor) ground else BlockView.EMPTY
    }

    private fun columns(world: VoxelWorld, eye: Vector3, yaw: Double, pitch: Double, fov: Double): Map<BlockColumn, ColumnHeights> {
        val directions = HeightColumnsTest.Pose(eye, yaw, pitch, fov).directions()
        val rays = ScreenRays.visibleDirections(directions, mask).map { RayCaster.cast(world, emptyList(), eye, it, REACH) }
        return HeightColumns.accumulate(rays, 0, eye.y)
    }

    private fun report(columns: Map<BlockColumn, ColumnHeights>, yaw: Double = 0.0) = HeightGrid.report(columns, emptyMap(), BlockColumn(0, 0), yaw)

    private val standing = Vector3(0.5, 1.62, 0.5)

    private fun grid(report: HeightGridReport, ahead: Int) = report.wire(withNames = false, ahead = ahead)["rows"] as List<*>

    @HegelTest(testCases = 100)
    fun flatGroundIsNeverContradictedAnyCellsAhead(tc: TestCase) {
        val yaw = tc.draw(doubles().min(-180.0).max(180.0), "yaw")
        val pitch = tc.draw(doubles().min(-10.0).max(40.0), "pitch")
        val fov = tc.draw(doubles().min(60.0).max(110.0), "fov")
        val x = tc.draw(integers().min(0).max(999), "x") / 1000.0
        val z = tc.draw(integers().min(0).max(999), "z") / 1000.0
        val columns = columns(flat(), Vector3(x, 1.62, z), yaw, pitch, fov)
        for (row in HeightGrid.cellColumns(BlockColumn(0, 0), yaw, from = 0)) for (cell in row) {
            val heights = columns[cell] ?: continue
            heights.atLeast?.let { assertTrue(it <= HalfBlocks(0), "lower bound ${it.text()} above flat ground at $cell") }
            heights.atMost?.let { assertTrue(it >= HalfBlocks(0), "upper bound ${it.text()} below flat ground at $cell") }
        }
    }

    /** What the rays give at the client's settings, as a count. It documents the sparse sampling far out; it is not a guarantee. */
    @Test
    fun flatGroundAtPitchFiveHasExactHeightsMostOfTheWayOut() {
        val report = report(columns(flat(), standing, 0.0, 5.0, 90.0))
        // The centre row runs under the crosshair's mask, so it is left out.
        for (row in listOf(0, 1, 3, 4)) {
            val exact = report.rows[row].count { it == "0" }
            assertTrue(exact >= 7, "row $row has $exact exact cells of ${report.rows[row]}")
            assertTrue(report.rows[row].drop(1).take(HeightGrid.DEFAULT_AHEAD).all { it == "0" }, "the nearest five of row $row: ${report.rows[row]}")
        }
    }

    @Test
    fun aPitSixBlocksOutIsFlatGroundToTheFiveAheadGridAndAnythingButToTheTenAheadOne() {
        val report = report(columns(pit(from = 6, to = 8, depth = 3, halfWidth = 3), standing, 0.0, 5.0, 90.0))
        for (row in listOf(0, 1, 3, 4)) {
            assertEquals(List(HeightGrid.DEFAULT_AHEAD) { "0" }, (grid(report, 5)[row] as List<*>), "row $row at ahead 5")
            for (ahead in 6..8) {
                val cell = report.rows[row][ahead]
                assertTrue(cell != "0" && cell.endsWith("?"), "$ahead ahead in row $row reads $cell")
            }
        }
    }

    private companion object {
        const val REACH = 12.0
    }
}
