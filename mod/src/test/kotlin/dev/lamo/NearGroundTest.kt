package dev.lamo

import com.google.gson.Gson
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Test

/** The near ground read's rules against a world of a few blocks. Feet are at y 64 standing on ground whose top is at 64, in the block (0, 0). */
class NearGroundTest {
    private class Blocks : GroundWorld {
        val tops = HashMap<Triple<Int, Int, Int>, Double>()
        val fluids = HashMap<Triple<Int, Int, Int>, String>()

        init {
            for (x in -6..6) for (z in -6..6) for (y in 50..63) tops[Triple(x, y, z)] = 1.0
        }

        fun dig(x: Int, z: Int, down: Int) {
            for (y in 64 - down..63) tops.remove(Triple(x, y, z))
        }

        fun fill(x: Int, y: Int, z: Int, fluid: String) {
            fluids[Triple(x, y, z)] = fluid
        }

        override fun fluid(x: Int, y: Int, z: Int) = fluids[Triple(x, y, z)]

        override fun top(x: Int, y: Int, z: Int) = tops[Triple(x, y, z)]
    }

    private val feet = Vector3(0.5, 64.0, 0.5)

    private fun grounds(cells: List<NearCell>) = cells.map { it.ground }

    @Test
    fun `flat ground is 0 under the feet and along every way`() {
        val near = NearGroundRules.read(Blocks(), feet, 0.0)
        assertEquals("0", near.here.ground)
        for (way in listOf(near.forward, near.back, near.left, near.right)) assertEquals(listOf("0", "0", "0"), grounds(way))
        assertNull(near.here.fluid)
    }

    @Test
    fun `the ways are the camera's yaw, behind it, and to its left and right`() {
        val world = Blocks()
        world.dig(0, 1, 7)
        world.dig(-1, 0, 7)
        val south = NearGroundRules.read(world, feet, 0.0)
        assertEquals(listOf("-7", "0", "0"), grounds(south.forward))
        assertEquals(listOf("0", "0", "0"), grounds(south.back))
        assertEquals(listOf("0", "0", "0"), grounds(south.left))
        assertEquals(listOf("-7", "0", "0"), grounds(south.right))
        val west = NearGroundRules.read(world, feet, 90.0)
        assertEquals(listOf("-7", "0", "0"), grounds(west.forward))
        assertEquals(listOf("-7", "0", "0"), grounds(west.left))
        assertEquals(listOf("0", "0", "0"), grounds(west.right))
        val north = NearGroundRules.read(world, feet, 180.0)
        assertEquals(listOf("-7", "0", "0"), grounds(north.back))
    }

    @Test
    fun `a rank is the column a walk of that many blocks ends in, wherever the feet are in their block`() {
        val world = Blocks()
        world.dig(0, 2, 6)
        assertEquals("0", NearGroundRules.read(world, Vector3(0.5, 64.0, 0.05), 0.0).forward[0].ground)
        assertEquals("-6", NearGroundRules.read(world, Vector3(0.5, 64.0, 0.05), 0.0).forward[1].ground)
        assertEquals("-6", NearGroundRules.read(world, Vector3(0.5, 64.0, 0.95), 0.0).forward[1].ground)
    }

    @Test
    fun `a step up, a slab and a wall show as the height of what the feet would stand on`() {
        val world = Blocks()
        world.tops[Triple(0, 64, 1)] = 1.0
        world.tops[Triple(0, 64, 2)] = 0.5
        world.tops[Triple(0, 64, 3)] = 1.0
        world.tops[Triple(0, 65, 3)] = 1.0
        assertEquals(listOf("+1", "+0.5", "+2"), grounds(NearGroundRules.read(world, feet, 0.0).forward))
    }

    @Test
    fun `heights are from the feet, which may stand on a slab`() {
        val world = Blocks()
        world.tops[Triple(0, 64, 0)] = 0.5
        assertEquals("0", NearGroundRules.read(world, Vector3(0.5, 64.5, 0.5), 0.0).here.ground)
        assertEquals("-0.5", NearGroundRules.read(world, Vector3(0.5, 64.5, 0.5), 0.0).forward[0].ground)
    }

    @Test
    fun `a column with no ground within 8 blocks below the feet's block is an upper bound`() {
        val world = Blocks()
        world.dig(0, 1, 63)
        assertEquals("<=-8?", NearGroundRules.read(world, feet, 0.0).forward[0].ground)
        val shallow = Blocks()
        shallow.dig(0, 1, 7)
        assertEquals("-7", NearGroundRules.read(shallow, feet, 0.0).forward[0].ground)
        val edge = Blocks()
        edge.dig(0, 1, 8)
        assertEquals("<=-8?", NearGroundRules.read(edge, feet, 0.0).forward[0].ground)
    }

    @Test
    fun `a fluid in the column is named, even above the ground`() {
        val world = Blocks()
        world.dig(0, 1, 5)
        world.dig(0, 2, 2)
        for (y in 59..63) world.fill(0, y, 1, "water")
        world.fill(0, 62, 2, "lava")
        world.fill(0, 63, 0, "water")
        val near = NearGroundRules.read(world, feet, 0.0)
        assertEquals("water", near.forward[0].fluid)
        assertEquals("-5", near.forward[0].ground)
        assertEquals("lava", near.forward[1].fluid)
        assertNull(near.forward[2].fluid)
        assertEquals("water", near.here.fluid)
    }

    @Test
    fun `a cell and the wire say only a height and a fluid`() {
        assertEquals("""{"ground":"-4"}""", Gson().toJson(NearCell("-4", null).wire()))
        assertEquals("""{"ground":"+1.5","fluid":"water"}""", Gson().toJson(NearCell("+1.5", "water").wire()))
        assertThrows(IllegalArgumentException::class.java) { NearCell("63.0", null) }
        assertThrows(IllegalArgumentException::class.java) { NearCell("0", "Water Block!") }
        val cell = NearCell("0", null)
        assertThrows(IllegalArgumentException::class.java) { NearGround(cell, listOf(cell), listOf(cell), listOf(cell), listOf(cell)) }
    }

    @Test
    fun `the height grid says the near ground only when asked`() {
        val near = NearGroundRules.read(Blocks(), feet, 0.0)
        val report = HeightGrid.report(emptyMap(), emptyMap(), BlockColumn(0, 0), 0.0, near)
        assertFalse(report.wire(withNames = true).containsKey("near"))
        assertEquals(near.wire(), report.wire(withNames = true, withNear = true)["near"])
        assertThrows(IllegalArgumentException::class.java) {
            HeightGrid.report(emptyMap(), emptyMap(), BlockColumn(0, 0), 0.0).wire(withNames = true, withNear = true)
        }
        assertEquals(HeightGridQuery(4, names = true, ahead = 5, from = 0, near = true), HeightGridQuery.parse("frame=4&names=1&from=0&near=1"))
        assertEquals(HeightGridQuery(4, names = false, ahead = 5, near = true), HeightGridQuery.parse("frame=4&near=1"))
        assertThrows(IllegalArgumentException::class.java) { HeightGridQuery.parse("frame=4&near=1&names=1") }
    }
}
