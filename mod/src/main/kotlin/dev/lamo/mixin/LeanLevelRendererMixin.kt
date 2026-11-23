package dev.lamo.mixin

import com.mojang.blaze3d.buffers.GpuBufferSlice
import com.mojang.blaze3d.resource.GraphicsResourceAllocator
import dev.lamo.CueHooks
import dev.lamo.HeightGridReader
import net.minecraft.client.Camera
import net.minecraft.client.DeltaTracker
import net.minecraft.client.multiplayer.ClientLevel
import net.minecraft.client.renderer.LevelRenderer
import org.joml.Matrix4f
import org.joml.Vector4f
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.Shadow
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * Experimental, applied only with `-Dlamo.experimental.lean=true` (`LamoMixinPlugin`, `Lean`). The world is never drawn: renderLevel ends at its head, before
 * any section is scheduled for meshing. It still notes what the reads take from a drawn world: the view and projection, and the crack overlays the game would
 * draw (the 32-block range of LevelRenderer's own extraction). Priority below the default, so it runs before the other mixins' head hooks.
 */
@Mixin(value = [LevelRenderer::class], priority = 900)
abstract class LeanLevelRendererMixin {
    @Shadow private var level: ClientLevel? = null

    @Inject(require = 1, method = ["renderLevel"], at = [At("HEAD")], cancellable = true)
    private fun `lamo$leanSkipWorld`(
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
        level?.let { CueHooks.undrawnCracks(it, camera.position(), this as Any as LevelRenderer) }
        ci.cancel()
    }
}
