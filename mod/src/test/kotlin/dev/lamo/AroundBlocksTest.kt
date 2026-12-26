package dev.lamo

import net.minecraft.SharedConstants
import net.minecraft.core.BlockPos
import net.minecraft.server.Bootstrap
import net.minecraft.world.level.BlockGetter
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.level.block.entity.BlockEntity
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.block.state.properties.BlockStateProperties
import net.minecraft.world.phys.shapes.CollisionContext
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test

/**
 * Which blocks and fluids the around read names, in small worlds of the game's own block states: flat stone up to y 63, with the eye of a player standing on
 * it.
 */
class AroundBlocksTest {
    private val eye = Vector3(0.5, 65.62, 0.5)

    private class World(private val changed: Map<BlockPos, BlockState>) : BlockGetter {
        override fun getBlockEntity(pos: BlockPos): BlockEntity? = null

        override fun getBlockState(pos: BlockPos): BlockState = changed[pos] ?: (if (pos.y < SURFACE) Blocks.STONE else Blocks.AIR).defaultBlockState()

        override fun getFluidState(pos: BlockPos) = getBlockState(pos).fluidState

        override fun getHeight() = 384

        override fun getMinY() = -64
    }

    private fun fill(state: BlockState, x: IntRange, y: IntRange, z: IntRange) =
        x.flatMap { bx -> y.flatMap { by -> z.map { bz -> BlockPos(bx, by, bz) to state } } }.toMap()

    /** The places named, by id, with every block space lit by [light]. */
    private fun named(changed: Map<BlockPos, BlockState>, light: Int = 15): Map<String, List<BlockPos>> {
        val world = World(changed)
        val candidates = BlockCandidates(world)
        for (pos in BlockPos.betweenClosed(-REACH, SURFACE - DEPTH, -REACH, REACH, SURFACE + DEPTH, REACH)) {
            val d = Vector3(pos.x + 0.5, pos.y + 0.5, pos.z + 0.5) - eye
            val state = world.getBlockState(pos)
            if (!state.isAir) candidates.consider(state, pos.x, pos.y, pos.z, d.x * d.x + d.y * d.y + d.z * d.z)
        }
        val sight = BlockSight(world, LevelVoxels(world, CollisionContext.empty(), onlyDrawn = true), eye, { light }, nightVision = false)
        return candidates
            .nearest()
            .mapValues { (_, nearest) -> Around.places(nearest, sight::of).map { (it, _) -> BlockPos(it.x, it.y, it.z) } }
            .filterValues { it.isNotEmpty() }
    }

    @Test
    fun `a pool of water and one of lava are named where the eye sees them, near and across flat ground`() {
        for (away in listOf(3, 12, 20)) {
            val water = fill(Blocks.WATER.defaultBlockState(), away..away + 5, 61..63, -4..4)
            val lava = fill(Blocks.LAVA.defaultBlockState(), -away - 5..-away, 61..63, -4..4)
            val named = named(water + lava)
            assertEquals(true, named["water"]?.all { it in water && it.y == SURFACE - 1 }, "water $away blocks away: ${named["water"]}")
            assertEquals(true, named["lava"]?.all { it in lava && it.y == SURFACE - 1 }, "lava $away blocks away: ${named["lava"]}")
        }
    }

    @Test
    fun `a wide lake is named from far across flat ground, though the shore hides its nearest water`() {
        for (away in listOf(30, 40)) {
            val lake = fill(Blocks.WATER.defaultBlockState(), away..REACH, 61..63, -REACH..REACH)
            assertEquals(true, named(lake)["water"]?.all { it in lake && it.y == SURFACE - 1 }, "a lake $away blocks away")
        }
    }

    @Test
    fun `a fluid behind a wall or under the ground is not named, and hides no pool in sight`() {
        val wall = fill(Blocks.STONE.defaultBlockState(), 4..4, 64..70, -20..20)
        val behind = fill(Blocks.LAVA.defaultBlockState(), 6..9, 63..63, -2..2)
        val buried = fill(Blocks.LAVA.defaultBlockState(), -3..3, 58..61, -3..3)
        assertEquals(null, named(wall + behind + buried)["lava"])
        val pool = fill(Blocks.LAVA.defaultBlockState(), -12..-9, 63..63, -2..2)
        assertEquals(true, named(wall + behind + buried + pool)["lava"]?.all { it in pool })
    }

    @Test
    fun `in the dark lava is named by its own light and water is not named`() {
        val pools = fill(Blocks.WATER.defaultBlockState(), 3..6, 63..63, -2..2) + fill(Blocks.LAVA.defaultBlockState(), -6..-3, 63..63, -2..2)
        assertEquals(setOf("lava"), named(pools, light = 0).keys)
    }

    @Test
    fun `a barrier is not named, and one that holds water is named as the water the frame shows`() {
        val barrier = Blocks.BARRIER.defaultBlockState()
        val place = BlockPos(3, 64, 0)
        assertEquals(setOf("stone"), named(mapOf(place to barrier)).keys)
        assertEquals(mapOf("water" to listOf(place)), named(mapOf(place to barrier.setValue(BlockStateProperties.WATERLOGGED, true))) - "stone")
    }

    private companion object {
        /** The first height above the ground, and how far the worlds are scanned around it. */
        const val SURFACE = 64
        const val DEPTH = 8
        const val REACH = 48

        @JvmStatic
        @BeforeAll
        fun registries() {
            SharedConstants.tryDetectVersion()
            Bootstrap.bootStrap()
        }
    }
}
