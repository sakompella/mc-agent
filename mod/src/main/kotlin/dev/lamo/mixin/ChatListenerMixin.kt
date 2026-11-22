package dev.lamo.mixin

import com.mojang.authlib.GameProfile
import dev.lamo.ChatBridge
import java.time.Instant
import net.minecraft.client.multiplayer.chat.ChatListener
import net.minecraft.network.chat.ChatType
import net.minecraft.network.chat.Component
import net.minecraft.network.chat.PlayerChatMessage
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable

/**
 * A player's chat message is shown through showMessageToPlayer, the only place with the sender's profile. ChatComponentMixin takes the message from the chat
 * itself.
 */
@Mixin(ChatListener::class)
abstract class ChatListenerMixin {
    @Inject(require = 1, method = ["showMessageToPlayer"], at = [At("HEAD")])
    private fun `lamo$playerMessageStarted`(
        type: ChatType.Bound,
        message: PlayerChatMessage,
        decorated: Component,
        sender: GameProfile,
        onlyShowSecureChat: Boolean,
        received: Instant,
        cir: CallbackInfoReturnable<Boolean>,
    ) {
        val kind = type.chatType().unwrapKey().map { it.identifier().path }.orElse("")
        val target = type.targetName().map { it.string }.orElse(null)
        ChatBridge.playerMessageStarted(sender.id(), sender.name(), message.decoratedContent().string, kind, target)
    }

    @Inject(require = 1, method = ["showMessageToPlayer"], at = [At("RETURN")])
    private fun `lamo$playerMessageEnded`(cir: CallbackInfoReturnable<Boolean>) {
        ChatBridge.playerMessageEnded()
    }
}
