package dev.lamo

import net.minecraft.client.Minecraft
import net.minecraft.core.BlockPos
import net.minecraft.core.SectionPos
import net.minecraft.world.effect.MobEffects
import net.minecraft.world.phys.shapes.CollisionContext

/**
 * The visible-surfaces read of the frame the game just drew, from the same view, fog range and screen masks as the height grid ([HeightGridReader.drawnFrame]).
 * Render thread only. Each ray of [VisibleSurfaces]' grid stops at the first drawn block shape or fluid surface, or at the conservative box of an entity the
 * frame draws (which then names nothing). A sample names what it met only when the frame shows it legibly: the block's chunk section is compiled and drawn this
 * frame, the face is lit ([VisibleSurfaces.lit], from the light in front of the face seen) and it is near enough to span [VisibleSurfaces.MIN_BLOCK_PIXELS]. A
 * block changed since its section was last meshed can still be named by its new state until the mesh catches up: frame identity does not synchronize voxel
 * state with asynchronous mesh rebuilds.
 */
internal object SurfacesReader {
    private val timer = ReadTimer("Visible surfaces")

    fun read(mc: Minecraft): SurfacesReport? = timer.time {
        val frame = HeightGridReader.drawnFrame(mc) ?: return@time null
        val eye = frame.view.eye
        val length = VisibleSurfaces.length(frame.view, mc.mainRenderTarget.height, frame.range)
        val entities = HeightGridReader.entityBoxes(mc, frame.level, frame.camera, eye, length, frame.partialTick)
        val world = LevelVoxels(frame.level, CollisionContext.of(frame.player), onlyDrawn = true)
        val nightVision = frame.player.hasEffect(MobEffects.NIGHT_VISION)
        val darken = frame.level.skyDarken
        VisibleSurfaces.read(frame.view, world, entities, frame.mask, length) { nameOf(mc, frame, it, nightVision, darken) }
    }

    private fun nameOf(mc: Minecraft, frame: HeightGridReader.DrawnFrame, sample: RaySample, nightVision: Boolean, darken: Int): String? {
        val stop = sample.stop ?: return null
        val pos =
            when (stop) {
                is Stop.Block -> BlockPos(stop.x, stop.y, stop.z)
                is Stop.Fluid -> BlockPos(stop.x, stop.y, stop.z)
                is Stop.Entity -> return null
            }
        val shown =
            if (Lean.on) frame.level.chunkSource.hasChunk(SectionPos.blockToSectionCoord(pos.x), SectionPos.blockToSectionCoord(pos.z))
            else mc.levelRenderer.isSectionCompiledAndVisible(pos)
        if (!shown) return null
        val state = frame.level.getBlockState(pos)
        val emits = state.lightEmission > 0 || (stop is Stop.Fluid && stop.kind == FluidKind.LAVA)
        val end = sample.end
        val litAt = if (end is RayEnd.Block) pos.offset(end.face.dx, end.face.dy, end.face.dz) else pos
        if (!VisibleSurfaces.lit(frame.level.getRawBrightness(litAt, darken), emits, nightVision)) return null
        return SightReader.surfaceName(frame.level, stop)?.takeIf(Sight::isName)
    }
}
