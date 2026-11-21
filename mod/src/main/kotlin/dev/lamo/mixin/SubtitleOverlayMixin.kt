package dev.lamo.mixin

import dev.lamo.SubtitleCapture
import net.minecraft.client.gui.Font
import net.minecraft.client.gui.GuiGraphics
import net.minecraft.client.gui.components.SubtitleOverlay
import net.minecraft.network.chat.Component
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Redirect

/**
 * The subtitle overlay draws each row as an optional arrow (`<` or `>`, as a String) and then its text (a Component). Both are drawn as before; the bridge
 * learns of each at the moment it is drawn, so it reports a row only if vanilla drew it, with the arrow vanilla drew.
 */
@Mixin(SubtitleOverlay::class)
abstract class SubtitleOverlayMixin {
    @Redirect(
        require = 1,
        method = ["render"],
        at = [At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Lnet/minecraft/client/gui/Font;Ljava/lang/String;III)V")],
    )
    private fun `lamo$arrowDrawn`(graphics: GuiGraphics, font: Font, arrow: String, x: Int, y: Int, color: Int) {
        graphics.drawString(font, arrow, x, y, color)
        SubtitleCapture.arrowDrawn(arrow)
    }

    @Redirect(
        require = 1,
        method = ["render"],
        at =
            [
                At(
                    value = "INVOKE",
                    target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Lnet/minecraft/client/gui/Font;Lnet/minecraft/network/chat/Component;III)V",
                )
            ],
    )
    private fun `lamo$textDrawn`(graphics: GuiGraphics, font: Font, text: Component, x: Int, y: Int, color: Int) {
        graphics.drawString(font, text, x, y, color)
        SubtitleCapture.rowDrawn(text.string)
    }
}
