@file:JvmName("ScreenEffectRendererStaticMixin")
@file:Mixin(ScreenEffectRenderer::class)

package dev.lamo.mixin

import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.CueHooks
import dev.lamo.HeightGridReader
import dev.lamo.Overlay
import net.minecraft.client.Minecraft
import net.minecraft.client.renderer.MultiBufferSource
import net.minecraft.client.renderer.ScreenEffectRenderer
import net.minecraft.client.renderer.texture.TextureAtlasSprite
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/*
 * The static hooks of ScreenEffectRenderer, split out of ScreenEffectRendererMixin: a static handler
 * for a static target can only be a file-facade mixin (ADR-0025).
 */

@Inject(require = 1, method = ["renderTex"], at = [At("HEAD")])
private fun `lamo$blockOverlay`(sprite: TextureAtlasSprite, pose: PoseStack, buffers: MultiBufferSource, ci: CallbackInfo) {
    HeightGridReader.fullScreenOverlayDrawn()
    CueHooks.overlay(Overlay.IN_WALL)
}

@Inject(require = 1, method = ["renderWater"], at = [At("HEAD")])
private fun `lamo$waterOverlay`(mc: Minecraft, pose: PoseStack, buffers: MultiBufferSource, ci: CallbackInfo) {
    CueHooks.overlay(Overlay.WATER)
}

@Inject(require = 1, method = ["renderFire"], at = [At("HEAD")])
private fun `lamo$fireOverlay`(pose: PoseStack, buffers: MultiBufferSource, sprite: TextureAtlasSprite, ci: CallbackInfo) {
    HeightGridReader.fireDrawn()
    CueHooks.overlay(Overlay.FIRE)
}
