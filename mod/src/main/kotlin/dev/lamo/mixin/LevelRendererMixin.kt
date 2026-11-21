package dev.lamo.mixin

import com.mojang.blaze3d.buffers.GpuBufferSlice
import com.mojang.blaze3d.resource.GraphicsResourceAllocator
import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.CueHooks
import dev.lamo.HeightGridReader
import net.minecraft.client.Camera
import net.minecraft.client.DeltaTracker
import net.minecraft.client.renderer.LevelRenderer
import net.minecraft.client.renderer.MultiBufferSource
import net.minecraft.client.renderer.state.LevelRenderState
import org.joml.Matrix4f
import org.joml.Vector4f
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(LevelRenderer::class)
class LevelRendererMixin {
    /** GameRenderer.renderLevel passes the final view and projection here: FOV, bobbing, hurt tilt and the portal/nausea warp are applied. */
    @Inject(require = 1, method = ["renderLevel"], at = [At("HEAD")])
    private fun `lamo$viewDrawn`(
        allocator: GraphicsResourceAllocator,
        deltaTracker: DeltaTracker,
        outline: Boolean,
        camera: Camera,
        view: Matrix4f,
        projection: Matrix4f,
        cullingProjection: Matrix4f,
        fog: GpuBufferSlice,
        fogColor: Vector4f,
        sky: Boolean,
        ci: CallbackInfo,
    ) {
        HeightGridReader.viewDrawn(camera, view, projection)
    }

    /** The crack overlays the frame draws on blocks, from the list the game extracted for it. */
    @Inject(require = 1, method = ["renderBlockDestroyAnimation"], at = [At("HEAD")])
    private fun `lamo$cracksDrawn`(pose: PoseStack, buffers: MultiBufferSource.BufferSource, state: LevelRenderState, ci: CallbackInfo) {
        CueHooks.cracks(state.blockBreakingRenderStates)
    }
}
