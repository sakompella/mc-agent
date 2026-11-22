package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/** The around read's rules against small worlds of their own, with no game. */
class AroundTest {
    private val eye = Vector3(0.5, 64.6, 0.5)
    private val south = Vector3(0.0, 0.0, 1.0)

    private fun candidate(name: String, x: Int, y: Int, z: Int) =
        BlockCandidate(name, x, y, z, (x + 0.5 - eye.x) * (x + 0.5 - eye.x) + (y + 0.5 - eye.y) * (y + 0.5 - eye.y) + (z + 0.5 - eye.z) * (z + 0.5 - eye.z))

    private fun spot(blocks: Double = 5.0, yaw: Int = 0, pitch: Int = 0) = AroundSpot(blocks, yaw, pitch, Vector3(1.0, 2.0, 3.0))

    private val cube = BlockView(listOf(Box(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)), listOf(Box(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)), null, true)

    private fun world(vararg solid: Triple<Int, Int, Int>) = VoxelWorld { x, y, z -> if (Triple(x, y, z) in solid) cube else BlockView.EMPTY }

    private fun withBlocks(world: VoxelWorld, vararg blocks: BlockCandidate) = VoxelWorld { x, y, z ->
        if (blocks.any { it.x == x && it.y == y && it.z == z }) cube else world.at(x, y, z)
    }

    private fun sees(world: VoxelWorld): (BlockCandidate) -> Vector3? = { c ->
        val aim = Vector3(c.x + 0.5, c.y + 0.5, c.z + 0.5)
        val to = aim - eye
        val sample = RayCaster.cast(world, emptyList(), eye, to.normalized(), to.length() + 1.0)
        val stop = sample.stop
        if (stop is Stop.Block && stop.x == c.x && stop.y == c.y && stop.z == c.z) eye + sample.direction * sample.length else null
    }

    @Test
    fun `the turn from facing south is right for west, a half turn for north, and negative pitch for up`() {
        assertEquals(0 to 0, Around.turn(south, south))
        assertEquals(90 to 0, Around.turn(south, Vector3(-1.0, 0.0, 0.0)))
        assertEquals(-90 to 0, Around.turn(south, Vector3(1.0, 0.0, 0.0)))
        assertEquals(180, Math.abs(Around.turn(south, Vector3(0.0, 0.0, -1.0)).first))
        assertEquals(0 to -45, Around.turn(south, Vector3(0.0, 1.0, 1.0).normalized()))
        assertEquals(0 to 45, Around.turn(south, Vector3(0.0, -1.0, 1.0).normalized()))
        assertEquals(-90 to 0, Around.turn(Vector3(-1.0, 0.0, 0.0), south))
    }

    @Test
    fun `a spot gives the distance to a tenth and the turn to the point seen from the eye`() {
        val spot = Around.spot(eye, south, eye + Vector3(-3.0, 0.0, 4.0), Vector3(0.0, 0.0, 0.0))
        assertEquals(5.0, spot.blocks)
        assertEquals(37, spot.yaw)
        assertEquals(0, spot.pitch)
    }

    @Test
    fun `a block behind a wall is not named, and one beside the wall is`() {
        val wall = world(Triple(0, 64, 2), Triple(-1, 64, 2), Triple(1, 64, 2))
        val hidden = candidate("iron_ore", 0, 64, 5)
        val open = candidate("iron_ore", 4, 64, 3)
        val named = Around.places(listOf(hidden, open), sees(withBlocks(wall, hidden, open)))
        assertEquals(listOf(open), named.map { it.first })
    }

    @Test
    fun `places are the nearest first, three at most, none within three blocks of one named`() {
        val candidates =
            listOf(
                candidate("oak_log", 0, 64, 6),
                candidate("oak_log", 0, 65, 6),
                candidate("oak_log", 1, 64, 6),
                candidate("oak_log", 8, 64, 8),
                candidate("oak_log", 12, 64, 2),
                candidate("oak_log", -9, 64, 9),
                candidate("oak_log", 2, 64, 30),
            )
        val named = Around.places(candidates.reversed(), sees(withBlocks(world(), *candidates.toTypedArray()))).map { it.first }
        assertEquals(listOf(0 to 6, 8 to 8, 12 to 2), named.map { it.x to it.z })
        assertEquals(Around.PER_ID, named.size)
        for (a in named) for (b in named) if (a !== b)
            assertTrue(Math.hypot(Math.hypot((a.x - b.x).toDouble(), (a.y - b.y).toDouble()), (a.z - b.z).toDouble()) >= Around.SPACING)
        assertEquals(named.sortedBy { it.distanceSquared }, named)
    }

    @Test
    fun `no place is named for an id none of whose candidates is in sight`() {
        assertEquals(emptyList<Any>(), Around.places(listOf(candidate("diamond_ore", 0, 40, 3)), { null }))
    }

    @Test
    fun `at most the ids with the nearest places are kept, and all their places come out nearest first`() {
        val byId = (0 until Around.MAX_IDS + 5).associate { "id_$it" to listOf(it + 1.0, it + 100.0) }
        val kept = Around.nearestIds(byId) { it }
        assertEquals(2 * Around.MAX_IDS, kept.size)
        assertEquals(kept.sorted(), kept)
        assertEquals(1.0, kept.first())
        assertFalse(kept.contains(Around.MAX_IDS + 1.0))
    }

    @Test
    fun `a report refuses more places of an id or kind than it may name`() {
        val block = AroundBlock("oak_log", spot())
        assertThrows(IllegalArgumentException::class.java) { AroundReport(List(Around.PER_ID + 1) { block }, emptyList()) }
        val zombie = AroundEntity("zombie", spot())
        assertThrows(IllegalArgumentException::class.java) { AroundReport(emptyList(), List(Around.PER_KIND + 1) { zombie }) }
        assertThrows(IllegalArgumentException::class.java) { AroundBlock("Oak Log", spot()) }
        assertThrows(IllegalArgumentException::class.java) { AroundEntity("player", spot(), name = "not a name!") }
    }

    @Test
    fun `coordinates leave the mod only when the request asks for them`() {
        val report =
            AroundReport(
                listOf(AroundBlock("iron_ore", spot(14.2, -135, 20))),
                listOf(AroundEntity("player", spot(6.0), name = "Alex"), AroundEntity("item", spot(2.0), item = "oak_log")),
            )
        val without = report.wire(position = false)
        val with = report.wire(position = true)
        val block = (without["blocks"] as List<*>).single() as Map<*, *>
        assertEquals(mapOf("name" to "iron_ore", "blocks" to 14.2, "turn" to mapOf("yaw" to -135, "pitch" to 20)), block)
        assertNull(((without["entities"] as List<*>)[0] as Map<*, *>)["at"])
        assertEquals(mapOf("x" to 1.0, "y" to 2.0, "z" to 3.0), ((with["blocks"] as List<*>).single() as Map<*, *>)["at"])
        assertEquals("Alex", ((with["entities"] as List<*>)[0] as Map<*, *>)["name"])
        assertEquals("oak_log", ((with["entities"] as List<*>)[1] as Map<*, *>)["item"])
    }

    @Test
    fun `a spot refuses a distance beyond the radius and a turn out of range`() {
        assertThrows(IllegalArgumentException::class.java) { AroundSpot(Around.RADIUS + 5, 0, 0, Vector3(0.0, 0.0, 0.0)) }
        assertThrows(IllegalArgumentException::class.java) { AroundSpot(1.0, 181, 0, Vector3(0.0, 0.0, 0.0)) }
        assertThrows(IllegalArgumentException::class.java) { AroundSpot(1.0, 0, 91, Vector3(0.0, 0.0, 0.0)) }
    }
}
