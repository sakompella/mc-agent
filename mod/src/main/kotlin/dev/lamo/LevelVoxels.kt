package dev.lamo

import it.unimi.dsi.fastutil.longs.Long2ObjectOpenHashMap
import net.minecraft.core.BlockPos
import net.minecraft.world.level.BlockGetter
import net.minecraft.world.level.block.RenderShape
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.material.Fluids
import net.minecraft.world.phys.shapes.CollisionContext

/**
 * The level as the caster sees it, each block space read once per read. With [onlyDrawn], a block whose render shape is invisible and that has no block entity
 * (which draws chests and the like) has no drawn boxes, as the frame shows nothing there: barriers, structure voids.
 */
internal class LevelVoxels(private val level: BlockGetter, private val context: CollisionContext, private val onlyDrawn: Boolean = false) : VoxelWorld {
    private val cache = Long2ObjectOpenHashMap<BlockView>()
    private val pos = BlockPos.MutableBlockPos()

    override fun at(x: Int, y: Int, z: Int): BlockView {
        val key = BlockPos.asLong(x, y, z)
        return cache[key] ?: read(x, y, z).also { cache[key] = it }
    }

    private fun read(x: Int, y: Int, z: Int): BlockView {
        pos.set(x, y, z)
        val state = level.getBlockState(pos)
        val fluidState = level.getFluidState(pos)
        if (state.isAir && fluidState.isEmpty) return BlockView.EMPTY
        val undrawn = onlyDrawn && !isDrawn(state)
        val drawn =
            if (undrawn) emptyList() else state.getShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
        val collision = state.getCollisionShape(level, pos, context).toAabbs().map { Box(it.minX, it.minY, it.minZ, it.maxX, it.maxY, it.maxZ) }
        val kind =
            when {
                fluidState.type.isSame(Fluids.WATER) -> FluidKind.WATER
                fluidState.type.isSame(Fluids.LAVA) -> FluidKind.LAVA
                else -> null
            }
        return BlockView(drawn, collision, kind?.let { FluidView(it, fluidState.getHeight(level, pos).toDouble()) }, state.canOcclude())
    }
}

/** Whether the frame draws this block: not one whose render shape is invisible and that has no block entity (which draws chests and the like). */
internal fun isDrawn(state: BlockState) = !(state.renderShape == RenderShape.INVISIBLE && !state.hasBlockEntity())
