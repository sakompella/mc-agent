package dev.lamo.mixin

import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.gen.Accessor

@Mixin(AbstractContainerScreen::class)
interface ContainerScreenAccessor {
    @Accessor("leftPos")
    fun lamoLeftPos(): Int

    @Accessor("topPos")
    fun lamoTopPos(): Int
}
