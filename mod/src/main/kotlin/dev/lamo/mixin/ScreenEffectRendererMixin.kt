package dev.lamo.mixin

import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.HeightGridReader
import net.minecraft.client.renderer.ScreenEffectRenderer
import net.minecraft.client.renderer.SubmitNodeCollector
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** The instance hook of ScreenEffectRenderer; its static ones are in ScreenEffectRendererStaticMixin. */
@Mixin(ScreenEffectRenderer::class)
class ScreenEffectRendererMixin {
    @Inject(
        require = 1,
        method = ["renderItemActivationAnimation"],
        at = [At(value = "INVOKE", target = "Lcom/mojang/blaze3d/vertex/PoseStack;pushPose()V", ordinal = 0)],
    )
    private fun `lamo$itemActivation`(pose: PoseStack, tick: Float, collector: SubmitNodeCollector, ci: CallbackInfo) {
        HeightGridReader.fullScreenOverlayDrawn()
    }
}
