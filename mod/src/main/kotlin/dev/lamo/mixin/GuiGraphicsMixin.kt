package dev.lamo.mixin

import com.mojang.blaze3d.pipeline.RenderPipeline
import dev.lamo.CueHooks
import net.minecraft.client.gui.GuiGraphics
import net.minecraft.resources.Identifier
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** The partial sprite blit, which draws the attack indicator's progress. */
@Mixin(GuiGraphics::class)
class GuiGraphicsMixin {
    @Inject(
        require = 1,
        method = ["blitSprite(Lcom/mojang/blaze3d/pipeline/RenderPipeline;Lnet/minecraft/resources/Identifier;IIIIIIII)V"],
        at = [At("HEAD")],
    )
    private fun `lamo$spriteDrawn`(
        pipeline: RenderPipeline,
        sprite: Identifier,
        textureWidth: Int,
        textureHeight: Int,
        u: Int,
        v: Int,
        x: Int,
        y: Int,
        width: Int,
        height: Int,
        ci: CallbackInfo,
    ) {
        CueHooks.sprite(sprite, textureWidth, textureHeight, width, height)
    }
}
