package dev.lamo

import net.minecraft.core.BlockPos
import net.minecraft.tags.FluidTags
import net.minecraft.world.level.Level
import net.minecraft.world.phys.shapes.CollisionContext

/** The level as the caster sees it, each block space read once per read. */
internal class LevelVoxels(private val level: Level, private val context: CollisionContext) : VoxelWorld {
    private val cache = HashMap<Long, BlockView>()
    private val pos = BlockPos.MutableBlockPos()

    override fun at(x: Int, y: Int, z: Int): BlockView = cache.getOrPut(BlockPos.asLong(x, y, z)) { read(x, y, z) }

    private fun read(x: Int, y: Int, z: Int): BlockView {
        pos.set(x, y, z)
        val state = level.getBlockState(pos)
        val fluidState = level.getFluidState(pos)
        if (state.isAir && fluidState.isEmpty) return BlockView.EMPTY
        val drawn = state.getShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
        val collision = state.getCollisionShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
        val kind = when {
            fluidState.`is`(FluidTags.WATER) -> FluidKind.WATER
            fluidState.`is`(FluidTags.LAVA) -> FluidKind.LAVA
            else -> null
        }
        return BlockView(drawn, collision, kind?.let { FluidView(it, fluidState.getHeight(level, pos).toDouble()) }, state.canOcclude())
    }
}
