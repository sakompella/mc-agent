package dev.lamo.mixin

import dev.lamo.HeightGridReader
import java.nio.ByteBuffer
import net.minecraft.client.renderer.fog.FogRenderer
import org.joml.Vector4f
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(FogRenderer::class)
class FogRendererMixin {
    /** setupFog writes the world's fog here once per frame, before the world is drawn (the constructor writes an empty buffer once). */
    @Inject(require = 1, method = ["updateBuffer"], at = [At("HEAD")])
    private fun `lamo$fogSet`(
        buffer: ByteBuffer,
        offset: Int,
        color: Vector4f,
        environmentalStart: Float,
        environmentalEnd: Float,
        renderDistanceStart: Float,
        renderDistanceEnd: Float,
        skyEnd: Float,
        cloudEnd: Float,
        ci: CallbackInfo,
    ) {
        HeightGridReader.fogSet(environmentalEnd, renderDistanceEnd)
    }
}
