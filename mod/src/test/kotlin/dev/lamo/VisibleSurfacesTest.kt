package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** The visible-surfaces read against small worlds of its own: patches from first-hit samples, with no game. */
class VisibleSurfacesTest {
    private val rig = SightTest.Rig(Vector3(0.5, 64.6, 0.5), 0.0, 0.0)

    private fun cell(col: Int, row: Int) = row * VisibleSurfaces.ACROSS + col

    private fun names(vararg named: Pair<Int, String>): List<String?> {
        val out = MutableList<String?>(VisibleSurfaces.CELLS) { null }
        for ((cell, name) in named) out[cell] = name
        return out
    }

    private fun report(names: List<String?>, distance: Double = 30.0) =
        VisibleSurfaces.report(names, List(VisibleSurfaces.CELLS) { distance }, rig.view).surfaces

    @Test
    fun `same-name samples merge only with their four neighbours`() {
        val surfaces = report(names(cell(0, 0) to "Stone", cell(1, 0) to "Stone", cell(2, 1) to "Stone", cell(1, 1) to "Oak Log"))
        assertEquals(listOf("Stone" to 2, "Oak Log" to 1, "Stone" to 1), surfaces.map { it.name to it.cells })
        val pair = surfaces.first()
        assertEquals(0.0, pair.box.left)
        assertEquals(2.0 / VisibleSurfaces.ACROSS, pair.box.right)
        assertEquals(0.0, pair.box.top)
        assertEquals(1.0 / VisibleSurfaces.DOWN, pair.box.bottom)
    }

    @Test
    fun `the box spans the cells that carried the name, and cells counts only those`() {
        // An L: the box covers a cell no sample named, which cells (3 of a 2 by 2 box) tells apart.
        val surfaces = report(names(cell(5, 5) to "Water", cell(5, 6) to "Water", cell(6, 6) to "Water"))
        val water = surfaces.single()
        assertEquals(3, water.cells)
        assertEquals(5.0 / VisibleSurfaces.ACROSS, water.box.left)
        assertEquals(7.0 / VisibleSurfaces.ACROSS, water.box.right)
    }

    @Test
    fun `the turn points at the patch's middle sample, right and down positive`() {
        val centre = VisibleSurfaces.ACROSS / 2
        val middle = VisibleSurfaces.DOWN / 2
        val right = report(names(cell(VisibleSurfaces.ACROSS - 1, middle) to "Stone")).single()
        assertTrue(right.yaw > 30, "yaw ${right.yaw}")
        assertTrue(kotlin.math.abs(right.pitch) <= 3, "pitch ${right.pitch}")
        val below = report(names(cell(centre, VisibleSurfaces.DOWN - 1) to "Stone")).single()
        assertTrue(below.pitch > 20, "pitch ${below.pitch}")
        assertTrue(kotlin.math.abs(below.yaw) <= 3, "yaw ${below.yaw}")
        val left = report(names(cell(0, middle) to "Stone")).single()
        assertTrue(left.yaw < -30, "yaw ${left.yaw}")
    }

    @Test
    fun `a distance comes only as near as the crosshair gives one`() {
        assertEquals(5, report(names(cell(3, 3) to "Stone"), 5.2).single().blocks)
        assertNull(report(names(cell(3, 3) to "Stone"), 30.0).single().blocks)
    }

    @Test
    fun `at most sixteen patches, the most cells first`() {
        val named = (0 until 20).map { cell(it * 2 % VisibleSurfaces.ACROSS, it / 16 * 2) to "Stone" } + listOf(cell(31, 17) to "Dirt", cell(30, 17) to "Dirt")
        val surfaces = report(names(*named.toTypedArray()))
        assertEquals(VisibleSurfaces.MAX_SURFACES, surfaces.size)
        assertEquals("Dirt", surfaces.first().name)
    }

    @Test
    fun `a name that is not a plain display name is unknown`() {
        assertTrue(report(names(cell(0, 0) to "Stone 3")).isEmpty())
    }

    /** A stone wall across layer [wallZ], with iron ore buried [depth] blocks behind its face or not at all. */
    private fun wall(wallZ: Int, ore: Int?) = VoxelWorld { _, _, z ->
        when {
            z == wallZ -> STONE
            ore != null && z == wallZ + ore -> ORE
            z in wallZ + 1..wallZ + 4 -> STONE
            else -> BlockView.EMPTY
        }
    }

    private fun named(world: VoxelWorld, ores: Set<Int>, length: Double = 50.0): List<SurfacePatch> =
        VisibleSurfaces.read(rig.view, world, emptyList(), NO_MASK, length) { sample ->
                when (val stop = sample.stop) {
                    is Stop.Block -> if (stop.z in ores) "Iron Ore" else "Stone"
                    else -> null
                }
            }
            .surfaces

    @HegelTest
    fun `ore hidden behind the face seen changes nothing`(tc: TestCase) {
        val wallZ = tc.draw(integers().min(3).max(40))
        val depth = tc.draw(integers().min(1).max(4))
        val ores = setOf(wallZ + depth)
        assertEquals(named(wall(wallZ, null), ores).map { it.wire() }, named(wall(wallZ, depth), ores).map { it.wire() })
    }

    @Test
    fun `a wall filling the view is one patch, and beyond the ray's length nothing is named`() {
        val near = named(wall(10, null), emptySet())
        assertEquals(listOf("Stone" to VisibleSurfaces.CELLS), near.map { it.name to it.cells })
        assertTrue(named(wall(10, null), emptySet(), length = 5.0).isEmpty())
    }

    @Test
    fun `masked samples name nothing and split patches`() {
        val mask = ScreenMask(100, 100, listOf(ScreenRect(45.0, 0.0, 55.0, 100.0)))
        val surfaces = VisibleSurfaces.read(rig.view, wall(10, null), emptyList(), mask, 50.0) { "Stone" }.surfaces
        assertEquals(2, surfaces.size)
        assertTrue(surfaces.sumOf { it.cells } < VisibleSurfaces.CELLS)
    }

    @Test
    fun `an entity in front hides the wall behind it`() {
        val mob = Box(-1.0, 63.0, 4.0, 2.0, 66.0, 5.0)
        val surfaces = VisibleSurfaces.read(rig.view, wall(10, null), listOf(mob), NO_MASK, 50.0) { if (it.stop is Stop.Block) "Stone" else null }.surfaces
        assertTrue(surfaces.sumOf { it.cells } < VisibleSurfaces.CELLS)
    }

    @Test
    fun `dark faces are unknown unless they give light or the player has night vision`() {
        assertFalse(VisibleSurfaces.lit(VisibleSurfaces.MIN_LIGHT - 1, emits = false, nightVision = false))
        assertTrue(VisibleSurfaces.lit(VisibleSurfaces.MIN_LIGHT, emits = false, nightVision = false))
        assertTrue(VisibleSurfaces.lit(0, emits = true, nightVision = false))
        assertTrue(VisibleSurfaces.lit(0, emits = false, nightVision = true))
    }

    @Test
    fun `rays stop at the fog, at the frame's size limit, or at the cap`() {
        assertEquals(20.0, VisibleSurfaces.length(rig.view, 1080, 20.0))
        // 90 degrees of vertical FOV on 360 rows: one block spans 8 pixels at 22.5 blocks.
        assertEquals(22.5, VisibleSurfaces.length(rig.view, 360, 500.0), 1e-6)
        assertEquals(VisibleSurfaces.MAX_LENGTH, VisibleSurfaces.length(rig.view, 100000, 500.0))
    }

    @Test
    fun `the wire is the whole allow-list`() {
        val patch = SurfacePatch("Oak Log", ScreenBox(0.0, 0.5, 0.25, 1.0), 3, -12, 4, 7)
        assertEquals(
            mapOf(
                "surfaces" to
                    listOf(
                        mapOf(
                            "name" to "Oak Log",
                            "box" to mapOf("left" to 0.0, "top" to 0.5, "right" to 0.25, "bottom" to 1.0),
                            "cells" to 3,
                            "turn" to mapOf("yaw" to -12, "pitch" to 4),
                            "blocks" to 7,
                        )
                    )
            ),
            SurfacesReport(listOf(patch)).wire(),
        )
        assertEquals(setOf("name", "box", "cells", "turn"), SurfacePatch("Stone", ScreenBox(0.0, 0.0, 1.0, 1.0), 1, 0, 0, null).wire().keys)
        assertThrows(IllegalArgumentException::class.java) { SurfacePatch("Stone", ScreenBox(0.0, 0.0, 1.0, 1.0), 1, 0, 0, 13) }
        assertThrows(IllegalArgumentException::class.java) { SurfacePatch("Stone", ScreenBox(0.0, 0.0, 1.0, 1.0), 0, 0, 0, null) }
        assertThrows(IllegalArgumentException::class.java) { SurfacesReport(List(17) { patch }) }
    }

    private companion object {
        private val CUBE = listOf(Box(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
        val STONE = BlockView(CUBE, CUBE, null, occludes = true)
        val ORE = BlockView(CUBE, CUBE, null, occludes = true)
        val NO_MASK = ScreenMask(1920, 1080, emptyList())
    }
}
