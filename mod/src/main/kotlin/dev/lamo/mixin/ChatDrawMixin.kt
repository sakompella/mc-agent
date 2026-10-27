package dev.lamo.mixin

import net.minecraft.client.gui.components.ChatComponent
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * Chat lines are drawn nowhere on this client. The HUD overlay and the open chat screen both draw them through this method; the chat screen's input box is
 * drawn by the screen itself and stays. Messages are still received and recorded (ChatComponentMixin).
 */
@Mixin(ChatComponent::class)
abstract class ChatDrawMixin {
    @Inject(
        require = 1,
        method = ["render(Lnet/minecraft/client/gui/GuiGraphics;Lnet/minecraft/client/gui/Font;IIIZZ)V"],
        at = [At("HEAD")],
        cancellable = true,
    )
    private fun `lamo$skipDrawing`(ci: CallbackInfo) {
        ci.cancel()
    }
}
