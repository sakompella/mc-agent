package dev.lamo

import net.minecraft.client.gui.screens.ChatScreen
import net.minecraft.client.gui.screens.ConfirmScreen
import net.minecraft.client.gui.screens.DeathScreen
import net.minecraft.client.gui.screens.DisconnectedScreen
import net.minecraft.client.gui.screens.InBedChatScreen
import net.minecraft.client.gui.screens.LevelLoadingScreen
import net.minecraft.client.gui.screens.PauseScreen
import net.minecraft.client.gui.screens.TitleScreen
import net.minecraft.client.gui.screens.inventory.AnvilScreen
import net.minecraft.client.gui.screens.inventory.BlastFurnaceScreen
import net.minecraft.client.gui.screens.inventory.ContainerScreen
import net.minecraft.client.gui.screens.inventory.CraftingScreen
import net.minecraft.client.gui.screens.inventory.CreativeModeInventoryScreen
import net.minecraft.client.gui.screens.inventory.FurnaceScreen
import net.minecraft.client.gui.screens.inventory.HopperScreen
import net.minecraft.client.gui.screens.inventory.HorseInventoryScreen
import net.minecraft.client.gui.screens.inventory.InventoryScreen
import net.minecraft.client.gui.screens.inventory.ShulkerBoxScreen
import net.minecraft.client.gui.screens.inventory.SignEditScreen
import net.minecraft.client.gui.screens.inventory.SmokerScreen
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen
import net.minecraft.client.gui.screens.options.OptionsScreen
import net.minecraft.client.gui.screens.options.SoundOptionsScreen
import net.minecraft.client.gui.screens.worldselection.SelectWorldScreen
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ScreenReaderTest {
    private fun assertKind(expected: ScreenKind, vararg screens: Class<*>) {
        for (type in screens) assertEquals(expected, ScreenReader.kindOf(type), type.simpleName)
    }

    @Test
    fun theScreensThatLeaveTheGameOrChangeItsSettingsTakeNoClicks() {
        val closed =
            listOf(
                TitleScreen::class.java,
                OptionsScreen::class.java,
                SoundOptionsScreen::class.java,
                SelectWorldScreen::class.java,
                JoinMultiplayerScreen::class.java,
                DisconnectedScreen::class.java,
                PauseScreen::class.java,
                DeathScreen::class.java,
                ChatScreen::class.java,
                SignEditScreen::class.java,
            )
        for (type in closed) assertFalse(ScreenReader.kindOf(type).takesClicks, type.simpleName)
        val open =
            listOf(InventoryScreen::class.java, CraftingScreen::class.java, FurnaceScreen::class.java, ContainerScreen::class.java, AnvilScreen::class.java)
        for (type in open) assertTrue(ScreenReader.kindOf(type).takesClicks, type.simpleName)
    }

    @Test fun inventoryScreens() = assertKind(ScreenKind.INVENTORY, InventoryScreen::class.java, CreativeModeInventoryScreen::class.java)

    @Test
    fun namedSlotsExcludeCreativeTabsAndNonContainerScreens() {
        assertFalse(ContainerSlots.supported(CreativeModeInventoryScreen::class.java))
        assertFalse(ContainerSlots.supported(ChatScreen::class.java))
        assertTrue(ContainerSlots.supported(InventoryScreen::class.java))
        assertTrue(ContainerSlots.supported(ContainerScreen::class.java))
        assertTrue(ContainerSlots.supported(CraftingScreen::class.java))
        assertTrue(ContainerSlots.supported(FurnaceScreen::class.java))
    }

    @Test fun craftingIsNotAGenericContainer() = assertKind(ScreenKind.CRAFTING, CraftingScreen::class.java)

    @Test fun everyFurnaceKind() = assertKind(ScreenKind.FURNACE, FurnaceScreen::class.java, BlastFurnaceScreen::class.java, SmokerScreen::class.java)

    @Test
    fun otherContainers() =
        assertKind(
            ScreenKind.CONTAINER,
            ContainerScreen::class.java,
            ShulkerBoxScreen::class.java,
            HopperScreen::class.java,
            HorseInventoryScreen::class.java,
            AnvilScreen::class.java,
        )

    @Test fun chatIncludingTheBedVariant() = assertKind(ScreenKind.CHAT, ChatScreen::class.java, InBedChatScreen::class.java)

    @Test
    fun deathAndPause() {
        assertKind(ScreenKind.DEATH, DeathScreen::class.java)
        assertKind(ScreenKind.PAUSE, PauseScreen::class.java)
    }

    @Test
    fun menus() =
        assertKind(
            ScreenKind.MENU,
            TitleScreen::class.java,
            SelectWorldScreen::class.java,
            JoinMultiplayerScreen::class.java,
            OptionsScreen::class.java,
            SoundOptionsScreen::class.java,
            DisconnectedScreen::class.java,
        )

    @Test fun anythingElseIsOther() = assertKind(ScreenKind.OTHER, SignEditScreen::class.java, ConfirmScreen::class.java, LevelLoadingScreen::class.java)
}
