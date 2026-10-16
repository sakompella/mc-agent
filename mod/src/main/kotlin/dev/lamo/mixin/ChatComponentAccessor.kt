package dev.lamo.mixin

import net.minecraft.client.GuiMessage
import net.minecraft.client.gui.components.ChatComponent
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.gen.Accessor

@Mixin(ChatComponent::class)
interface ChatComponentAccessor {
    @Accessor("trimmedMessages")
    fun lamoTrimmedMessages(): List<GuiMessage.Line>

    @Accessor("chatScrollbarPos")
    fun lamoScrollbarPos(): Int
}
