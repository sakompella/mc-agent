package dev.lamo.mixin

import dev.lamo.ChatBridge
import net.minecraft.client.GuiMessageTag
import net.minecraft.client.gui.components.ChatComponent
import net.minecraft.network.chat.Component
import net.minecraft.network.chat.MessageSignature
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * Every message the chat shows, player or system, is added here when the client receives it, before any line is drawn. The one-argument addMessage calls this
 * one.
 */
@Mixin(ChatComponent::class)
abstract class ChatComponentMixin {
    @Inject(
        require = 1,
        method = ["addMessage(Lnet/minecraft/network/chat/Component;Lnet/minecraft/network/chat/MessageSignature;Lnet/minecraft/client/GuiMessageTag;)V"],
        at = [At("HEAD")],
    )
    private fun `lamo$displayed`(message: Component, signature: MessageSignature?, tag: GuiMessageTag?, ci: CallbackInfo) {
        ChatBridge.displayed(message.string)
    }
}
