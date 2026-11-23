package dev.lamo

import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.tags.FluidTags
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.phys.shapes.CollisionContext

/** The client's own world, as the near ground read asks for it. Render thread only. */
internal class LevelGround(private val level: Level, private val context: CollisionContext) : GroundWorld {
    private val pos = BlockPos.MutableBlockPos()

    override fun fluid(x: Int, y: Int, z: Int): String? {
        val fluid = level.getFluidState(pos.set(x, y, z))
        return when {
            fluid.`is`(FluidTags.WATER) -> GameIds.of(Blocks.WATER)
            fluid.`is`(FluidTags.LAVA) -> GameIds.of(Blocks.LAVA)
            else -> null
        }
    }

    override fun top(x: Int, y: Int, z: Int): Double? {
        val shape = level.getBlockState(pos.set(x, y, z)).getCollisionShape(level, pos, context)
        return if (shape.isEmpty) null else shape.max(Direction.Axis.Y)
    }
}
