package dev.lamo

import dev.lamo.mixin.ChatComponentAccessor
import net.minecraft.client.GuiMessage
import net.minecraft.client.Minecraft
import net.minecraft.client.gui.screens.ChatScreen
import net.minecraft.client.gui.screens.DeathScreen
import net.minecraft.client.gui.screens.DisconnectedScreen
import net.minecraft.client.gui.screens.PauseScreen
import net.minecraft.client.gui.screens.Screen
import net.minecraft.client.gui.screens.TitleScreen
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen
import net.minecraft.client.gui.screens.inventory.AbstractFurnaceScreen
import net.minecraft.client.gui.screens.inventory.CraftingScreen
import net.minecraft.client.gui.screens.inventory.CreativeModeInventoryScreen
import net.minecraft.client.gui.screens.inventory.InventoryScreen
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen
import net.minecraft.client.gui.screens.options.OptionsScreen
import net.minecraft.client.gui.screens.options.OptionsSubScreen
import net.minecraft.client.gui.screens.worldselection.CreateWorldScreen
import net.minecraft.client.gui.screens.worldselection.SelectWorldScreen
import net.minecraft.client.player.LocalPlayer
import net.minecraft.tags.FluidTags
import net.minecraft.util.Mth
import net.minecraft.world.entity.LivingEntity
import net.minecraft.world.entity.player.ChatVisiblity

/**
 * Reads what the player's screen shows. Client thread only. The one place that touches Minecraft state for
 * GET /screen; it builds a [ScreenReport] and the report type decides what may leave.
 */
internal object ScreenReader {
    /** First match wins, so a subclass is listed before its superclass. */
    private val kinds: List<Pair<Class<*>, ScreenKind>> = listOf(
        DeathScreen::class.java to ScreenKind.DEATH,
        ChatScreen::class.java to ScreenKind.CHAT,
        PauseScreen::class.java to ScreenKind.PAUSE,
        InventoryScreen::class.java to ScreenKind.INVENTORY,
        CreativeModeInventoryScreen::class.java to ScreenKind.INVENTORY,
        CraftingScreen::class.java to ScreenKind.CRAFTING,
        AbstractFurnaceScreen::class.java to ScreenKind.FURNACE,
        AbstractContainerScreen::class.java to ScreenKind.CONTAINER,
        TitleScreen::class.java to ScreenKind.MENU,
        SelectWorldScreen::class.java to ScreenKind.MENU,
        CreateWorldScreen::class.java to ScreenKind.MENU,
        JoinMultiplayerScreen::class.java to ScreenKind.MENU,
        OptionsScreen::class.java to ScreenKind.MENU,
        OptionsSubScreen::class.java to ScreenKind.MENU,
        DisconnectedScreen::class.java to ScreenKind.MENU,
    )

    fun kindOf(screen: Class<*>): ScreenKind = kinds.firstOrNull { (type, _) -> type.isAssignableFrom(screen) }?.second ?: ScreenKind.OTHER

    fun read(mc: Minecraft): ScreenReport {
        val screen = mc.screen
        val player = mc.player
        if (screen == null) {
            if (player == null || mc.overlay != null) return ScreenReport(ScreenKind.OTHER, null, null, null, null)
            return ScreenReport(ScreenKind.WORLD, null, hud(mc, player), null, chatLines(mc, focused = false))
        }
        val kind = kindOf(screen.javaClass)
        val title = screen.title.string
        return ScreenReport(
            kind,
            title,
            hud = if (kind.showsHud && player != null) hud(mc, player) else null,
            slots = if (kind.showsSlots) slots(screen) else null,
            chat = if (kind.showsChat) chatLines(mc, focused = true) else null,
        )
    }

    /** Null when the HUD is hidden (F1) or none of it is drawn. */
    private fun hud(mc: Minecraft, player: LocalPlayer): Hud? {
        if (mc.options.hideGui) return null
        val survival = mc.gameMode?.canHurtPlayer() == true
        val mountShowsHealth = (player.vehicle as? LivingEntity)?.showVehicleHealth() == true
        val maxAir = player.maxAirSupply
        val air = player.airSupply.coerceIn(0, maxAir)
        val hud = Hud(
            health = if (survival) Mth.ceil(player.health) else null,
            hunger = if (survival && !mountShowsHealth) player.foodData.foodLevel else null,
            armor = if (survival) player.armorValue.takeIf { it > 0 } else null,
            air = if (survival && (player.isEyeInFluid(FluidTags.WATER) || air < maxAir)) Mth.ceil(air * 10f / maxAir) else null,
            experienceLevel = if (mc.gameMode?.hasExperience() == true) player.experienceLevel.takeIf { it > 0 } else null,
        )
        return hud.takeUnless { it.isEmpty() }
    }

    private fun slots(screen: Screen): List<SlotItem> {
        val menu = (screen as AbstractContainerScreen<*>).menu
        return menu.slots
            .filter { it.isActive && it.hasItem() }
            .map { SlotItem(it.index, it.item.hoverName.string, it.item.count) }
    }

    /** The HUD chat overlay needs the HUD; the chat screen always draws chat. */
    private fun chatLines(mc: Minecraft, focused: Boolean): List<String> {
        if (mc.options.chatVisibility().get() == ChatVisiblity.HIDDEN) return emptyList()
        if (!focused && mc.options.hideGui) return emptyList()
        val chat = mc.gui.chat
        val stored = (chat as ChatComponentAccessor)
        return ChatLines.visible(
            stored.lamoTrimmedMessages().map(::chatLine),
            stored.lamoScrollbarPos(),
            chat.linesPerPage,
            focused,
            mc.gui.guiTicks,
        )
    }

    private fun chatLine(line: GuiMessage.Line): ChatLine {
        val text = StringBuilder()
        line.content().accept { _, _, codePoint ->
            text.appendCodePoint(codePoint)
            true
        }
        return ChatLine(text.toString(), line.addedTime(), line.endOfEntry())
    }
}
