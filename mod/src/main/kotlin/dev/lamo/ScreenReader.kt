package dev.lamo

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
import net.minecraft.core.BlockPos
import net.minecraft.tags.FluidTags
import net.minecraft.util.Mth
import net.minecraft.world.entity.LivingEntity
import net.minecraft.world.entity.player.Inventory
import net.minecraft.world.inventory.CraftingContainer
import net.minecraft.world.inventory.ResultContainer
import net.minecraft.world.inventory.Slot

/**
 * Reads what the player's screen shows. Client thread only. The one place that touches Minecraft state for GET /screen; it builds a [ScreenReport] and the
 * report type decides what may leave.
 */
internal object ScreenReader {
    /** First match wins, so a subclass is listed before its superclass. */
    private val kinds: List<Pair<Class<*>, ScreenKind>> =
        listOf(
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

    fun read(mc: Minecraft, screenId: Long): ScreenReport {
        val screen = mc.screen
        val player = mc.player
        if (screen == null) {
            if (player == null || mc.overlay != null) return ScreenReport(ScreenKind.OTHER, null, null, null, screenId = screenId)
            val kind = ScreenKind.WORLD
            return ScreenReport(
                kind,
                null,
                hud(mc, player),
                null,
                hotbar = hotbar(mc, player, kind),
                screenId = screenId,
                effects = effects(mc, player, kind),
                inventory = inventory(player),
                sky = sky(mc, player, kind),
                weather = weather(mc, player, kind),
            )
        }
        val kind = kindOf(screen.javaClass)
        val title = screen.title.string
        return ScreenReport(
            kind,
            title,
            hud = if (kind.showsHud && player != null) hud(mc, player) else null,
            slots = if (kind.showsSlots) slots(screen) else null,
            carried = if (kind.showsSlots) carried(screen) else null,
            hotbar = player?.let { hotbar(mc, it, kind) },
            screenId = screenId,
            effects = player?.let { effects(mc, it, kind) },
            inventory = player?.let(::inventory),
            sky = sky(mc, player, kind),
            weather = weather(mc, player, kind),
        )
    }

    private fun effects(mc: Minecraft, player: LocalPlayer, kind: ScreenKind): List<Effect>? =
        if (!kind.showsEffects || mc.options.hideGui) null
        else player.activeEffects.filter { it.showIcon() }.map { Effect(it.effect.value().displayName.string, it.amplifier + 1) }

    private fun inventory(player: LocalPlayer): List<InventoryStack> {
        val inventory = player.inventory
        return (0..Inventory.SLOT_OFFHAND).mapNotNull { slot ->
            val stack = inventory.getItem(slot)
            if (stack.isEmpty) null else InventoryStack(SlotPlace.ofPlayerInventory(slot), Stack(stack.hoverName.string, stack.count))
        }
    }

    /**
     * Whether the player sees the sky: the world is drawn, the dimension has one (sky light and no ceiling: not the Nether or the End), and nothing stands
     * above the player's eyes. Underground or under a roof the sky is unknown.
     */
    private fun hasSky(mc: Minecraft, player: LocalPlayer?, kind: ScreenKind): Boolean {
        val level = mc.level ?: return false
        val type = level.dimensionType()
        return kind.showsHud && type.hasSkyLight() && !type.hasCeiling() && player != null && level.canSeeSky(BlockPos.containing(player.eyePosition))
    }

    private fun sky(mc: Minecraft, player: LocalPlayer?, kind: ScreenKind): SkyTime? =
        mc.level?.takeIf { hasSky(mc, player, kind) }?.let { SkyTime.of(it.dayTime) }

    private fun weather(mc: Minecraft, player: LocalPlayer?, kind: ScreenKind): Weather? =
        mc.level?.takeIf { hasSky(mc, player, kind) }?.let { Weather.of(it.getRainLevel(1f), it.getThunderLevel(1f)) }

    /** Null when the HUD is hidden (F1) or none of it is drawn. */
    private fun hud(mc: Minecraft, player: LocalPlayer): Hud? {
        if (mc.options.hideGui) return null
        val survival = mc.gameMode?.canHurtPlayer() == true
        val mountShowsHealth = (player.vehicle as? LivingEntity)?.showVehicleHealth() == true
        val maxAir = player.maxAirSupply
        val air = player.airSupply.coerceIn(0, maxAir)
        val hud =
            Hud(
                health = if (survival) Mth.ceil(player.health) else null,
                hunger = if (survival && !mountShowsHealth) player.foodData.foodLevel else null,
                armor = if (survival) player.armorValue.takeIf { it > 0 } else null,
                air = if (survival && (player.isEyeInFluid(FluidTags.WATER) || air < maxAir)) Mth.ceil(air * 10f / maxAir) else null,
                experienceLevel = if (mc.gameMode?.hasExperience() == true) player.experienceLevel.takeIf { it > 0 } else null,
            )
        return hud.takeUnless { it.isEmpty() }
    }

    private fun hotbar(mc: Minecraft, player: LocalPlayer, kind: ScreenKind): Hotbar? =
        Hotbar.drawn(kind, mc.options.hideGui, player.isSpectator) {
            val inventory = player.inventory
            val slots =
                (0 until Hotbar.SIZE).map { slot ->
                    val stack = inventory.getItem(slot)
                    if (stack.isEmpty) null else HotbarStack.of(stack.hoverName.string, stack.count, stack.isBarVisible, stack.barWidth)
                }
            Hotbar(slots, inventory.selectedSlot)
        }

    private fun slots(screen: Screen): List<SlotItem> {
        return ContainerSlots.visible(screen).map { slot ->
            val place = placeOf(slot)
            if (slot.hasItem()) SlotItem(slot.index, place, slot.item.hoverName.string, slot.item.count) else SlotItem(slot.index, place, null, 0)
        }
    }

    /** The menu's own structure names the part: the container behind the slot, never the screen it is shown on. */
    private fun placeOf(slot: Slot): SlotPlace =
        when (slot.container) {
            is Inventory -> SlotPlace.ofPlayerInventory(slot.containerSlot)
            is ResultContainer -> SlotPlace(SlotGroup.RESULT, slot.containerSlot)
            is CraftingContainer -> SlotPlace(SlotGroup.CRAFTING, slot.containerSlot)
            else -> SlotPlace(SlotGroup.CONTAINER, slot.containerSlot)
        }

    private fun carried(screen: Screen): Stack? {
        if (!ContainerSlots.supported(screen.javaClass)) return null
        val stack = (screen as AbstractContainerScreen<*>).menu.carried
        return if (stack.isEmpty) null else Stack(stack.hoverName.string, stack.count)
    }
}
