package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.longs
import dev.hegel.Generators.oneOf
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.random.Random
import org.bukkit.Location
import org.bukkit.Material
import org.bukkit.World
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class TrioTest {
    private val base = fromRegex("bench_[a-z0-9_]{1,40}").filter { WorldName.parse(it) != null }.map(::WorldName)
    private val dimension = sampledFrom(*Dimension.entries.toTypedArray())
    private val serverWorld = sampledFrom("world", "world_nether", "world_the_end")
    private val anyWorld = oneOf(text().maxSize(60), serverWorld, fromRegex("bench_[a-z0-9_]{0,44}"))

    private fun trioWorld(tc: TestCase): TrioWorld = TrioWorld(tc.draw(base), tc.draw(dimension))

    @Test
    fun aBaseNamesItsNetherAndEnd() {
        val task = WorldName("bench_task")
        assertEquals(listOf("bench_task", "bench_task_nether", "bench_task_the_end"), Dimension.entries.map(task::of))
        assertEquals(TrioWorld(task, Dimension.THE_END), TrioWorld.of("bench_task_the_end"))
        assertEquals(listOf<TrioWorld?>(null, null, null), listOf("world", "world_nether", "world_the_end").map(TrioWorld::of))
    }

    @HegelTest
    fun everyWorldOfATrioNamesItsTrio(tc: TestCase) {
        val world = trioWorld(tc)
        assertEquals(world, TrioWorld.of(world.base.of(world.dimension)))
    }

    @HegelTest
    fun aWorldBelongsToTheTrioItsNameSpellsOrToNone(tc: TestCase) {
        val name = tc.draw(anyWorld)
        val world = TrioWorld.of(name)
        if (world != null) assertEquals(name, world.base.of(world.dimension))
    }

    @HegelTest
    fun aPortalFromATrioLeadsToTheSameTrio(tc: TestCase) {
        val from = trioWorld(tc)
        val toward = tc.draw(dimension)
        val exit = PortalExit.of(from.base.of(from.dimension), toward.environment)
        val atSpawn = from.dimension == Dimension.THE_END && toward == Dimension.OVERWORLD
        assertEquals(if (atSpawn) PortalExit.Spawn(from.base.of(toward)) else PortalExit.Beside(from.base.of(toward)), exit)
    }

    @HegelTest
    fun portalsOutsideATrioAreTheServers(tc: TestCase) {
        val from = tc.draw(serverWorld)
        assertNull(PortalExit.of(from, tc.draw(dimension).environment))
        assertNull(PortalExit.of(tc.draw(base).value, World.Environment.CUSTOM))
    }

    @HegelTest
    fun aRespawnOutsideItsTrioMovesToTheTriosOverworld(tc: TestCase) {
        val from = trioWorld(tc)
        val other = trioWorld(tc)
        tc.assume(other.base != from.base)
        val vanilla = tc.draw(oneOf(serverWorld, sampledFrom(other.base.of(other.dimension))))
        assertEquals(from.base.of(Dimension.OVERWORLD), respawnWorld(from.base.of(from.dimension), vanilla))
    }

    @HegelTest
    fun aRespawnInsideItsTrioIsKept(tc: TestCase) {
        val from = trioWorld(tc)
        assertNull(respawnWorld(from.base.of(from.dimension), from.base.of(tc.draw(dimension))))
    }

    @HegelTest
    fun aRespawnFromOutsideATrioIsTheServers(tc: TestCase) {
        assertNull(respawnWorld(tc.draw(serverWorld), tc.draw(anyWorld)))
    }

    private class Ground(val x: Int, val z: Int, val radius: Int, val standing: Set<Pair<Int, Int>>) {
        fun standAt(x: Int, z: Int): Location? = if (x to z in standing) Location(null, x + 0.5, 64.0, z + 0.5) else null
    }

    private fun ground(tc: TestCase, minStanding: Int): Ground {
        val x = tc.draw(integers().min(-30_000_000).max(30_000_000))
        val z = tc.draw(integers().min(-30_000_000).max(30_000_000))
        val radius = tc.draw(integers().min(0).max(12))
        val columns = (-radius..radius).flatMap { dx -> (-radius..radius).map { dz -> x + dx to z + dz } }
        val stands = tc.draw(lists(booleans()).minSize(columns.size).maxSize(columns.size))
        val standing = columns.filterIndexed { i, _ -> stands[i] }.toSet()
        tc.assume(standing.size >= minStanding)
        return Ground(x, z, radius, standing)
    }

    @HegelTest
    fun aSpawnRespawnStandsWithinTheRadiusOrNowhere(tc: TestCase) {
        val ground = ground(tc, minStanding = 0)
        val spot = spreadSpawn(ground.x, ground.z, ground.radius, Random(tc.draw(longs())), ground::standAt)
        if (ground.standing.isEmpty()) {
            assertNull(spot)
        } else {
            assertTrue(spot != null && spot.blockX to spot.blockZ in ground.standing)
        }
    }

    @HegelTest
    fun spawnRespawnsSpreadOverThePlacesToStand(tc: TestCase) {
        val ground = ground(tc, minStanding = 2)
        val random = Random(tc.draw(longs()))
        val spots = List(64) { spreadSpawn(ground.x, ground.z, ground.radius, random, ground::standAt)?.let { spot -> spot.blockX to spot.blockZ } }.toSet()
        assertTrue(spots.size > 1 && ground.standing.containsAll(spots))
    }

    private fun solid(material: Material) = ColumnBlock(material, sturdyTop = true, passable = false, liquid = false)

    private fun open(material: Material) = ColumnBlock(material, sturdyTop = false, passable = true, liquid = false)

    private fun fluid(material: Material) = ColumnBlock(material, sturdyTop = false, passable = true, liquid = true)

    private val air = open(Material.AIR)
    private val height = integers().min(-64).max(300)

    /** A column with [blocks] from [floor] up, stone under them and air over them, with the server's highest motion-blocking block at [top]. */
    private fun standingHeightIn(floor: Int, top: Int, vararg blocks: ColumnBlock): Int? =
        standingHeight(top, -64) { y -> if (y < floor) solid(Material.STONE) else blocks.getOrElse(y - floor) { air } }

    @HegelTest
    fun aPlayerRespawnsOnOrdinaryGround(tc: TestCase) {
        val floor = tc.draw(height)
        val ground = solid(tc.draw(sampledFrom(Material.GRASS_BLOCK, Material.DIRT, Material.STONE, Material.SAND)))
        val plant = tc.draw(sampledFrom(air, open(Material.SHORT_GRASS), open(Material.DANDELION)))
        assertEquals(floor + 1, standingHeightIn(floor, floor, ground, plant))
    }

    @HegelTest
    fun aPlayerDoesNotRespawnInOrUnderAFluid(tc: TestCase) {
        val floor = tc.draw(height)
        val depth = tc.draw(integers().min(1).max(20))
        val liquid = fluid(tc.draw(sampledFrom(Material.WATER, Material.LAVA)))
        assertNull(standingHeightIn(floor, floor + depth, solid(Material.STONE), *Array(depth) { liquid }))
    }

    @HegelTest
    fun aPlayerDoesNotRespawnOnMagma(tc: TestCase) {
        val floor = tc.draw(height)
        assertNull(standingHeightIn(floor, floor, solid(Material.MAGMA_BLOCK)))
    }

    @HegelTest
    fun aPlayerDoesNotRespawnInABlockThatHurts(tc: TestCase) {
        val floor = tc.draw(height)
        val hurts =
            tc.draw(
                sampledFrom(
                    open(Material.SWEET_BERRY_BUSH),
                    open(Material.FIRE),
                    open(Material.SOUL_FIRE),
                    open(Material.POWDER_SNOW),
                    open(Material.WITHER_ROSE),
                    ColumnBlock(Material.CAMPFIRE, sturdyTop = false, passable = false, liquid = false),
                    ColumnBlock(Material.CACTUS, sturdyTop = false, passable = false, liquid = false),
                )
            )
        val atHead = tc.draw(booleans())
        val blocks = if (atHead) arrayOf(solid(Material.GRASS_BLOCK), air, hurts) else arrayOf(solid(Material.GRASS_BLOCK), hurts)
        assertNull(standingHeightIn(floor, if (hurts.passable) floor else floor + blocks.size - 1, *blocks))
    }
}
