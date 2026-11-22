package dev.lamo

import dev.lamo.mixin.ContainerScreenAccessor
import dev.lamo.mixin.RecipeBookScreenAccessor
import net.minecraft.client.gui.screens.Screen
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen
import net.minecraft.client.gui.screens.inventory.CreativeModeInventoryScreen
import net.minecraft.world.inventory.Slot

/** One visible-slot policy for screen reports and named clicks. Client thread only. */
internal object ContainerSlots {
    private const val ITEM_SIZE = 16

    // Creative tabs rearrange and hide slots independently of isActive. Point clicks still work there.
    fun supported(type: Class<*>): Boolean =
        AbstractContainerScreen::class.java.isAssignableFrom(type) && !CreativeModeInventoryScreen::class.java.isAssignableFrom(type)

    fun visible(screen: Screen): List<Slot> {
        if (!supported(screen.javaClass)) return emptyList()
        screen as AbstractContainerScreen<*>
        if (screen is RecipeBookScreenAccessor && screen.lamoWidthTooNarrow() && screen.lamoRecipeBook().isVisible) {
            return emptyList()
        }
        val origin = screen as ContainerScreenAccessor
        return screen.menu.slots.filter { slot ->
            slot.isActive &&
                center(
                    origin.lamoLeftPos(),
                    origin.lamoTopPos(),
                    slot.x,
                    slot.y,
                    screen.width,
                    screen.height,
                ) != null
        }
    }

    fun center(screen: Screen, index: Int): GuiPoint? {
        val slot = visible(screen).firstOrNull { it.index == index } ?: return null
        val origin = screen as ContainerScreenAccessor
        return center(origin.lamoLeftPos(), origin.lamoTopPos(), slot.x, slot.y, screen.width, screen.height)
    }

    /** A slot's 16 by 16 item area must be fully on screen. Use doubles before adding to avoid integer overflow. */
    fun center(left: Int, top: Int, slotX: Int, slotY: Int, width: Int, height: Int): GuiPoint? {
        val x = left.toDouble() + slotX
        val y = top.toDouble() + slotY
        if (x !in 0.0..(width - ITEM_SIZE).toDouble() || y !in 0.0..(height - ITEM_SIZE).toDouble()) return null
        return GuiPoint(x + ITEM_SIZE / 2, y + ITEM_SIZE / 2)
    }
}
