package dev.lamo

/**
 * What GET /screen may say about the player's screen (ADR-0030).
 *
 * This file is the whole allow-list. A field that is not a property of [ScreenReport], [Hud], [Hotbar], [HotbarStack], [SlotItem], [SlotPlace] or [Stack] and
 * not written by their `wire` functions cannot reach the wire, so coordinates, facing, the targeted block or entity, entity data, debug-screen data and server
 * data have no place to go. A field that is on screen only sometimes is null or absent the rest of the time.
 */
enum class ScreenKind(
    val wire: String,
    /** The HUD is drawn and not covered. */
    val showsHud: Boolean = false,
    /** Inventory or container slots are drawn. */
    val showsSlots: Boolean = false,
    /** A click lands on it. Only the item menus take clicks: the buttons of the death, pause and title-side screens leave the game or change its settings. */
    val takesClicks: Boolean = showsSlots,
) {
    WORLD("world", showsHud = true),
    INVENTORY("inventory", showsSlots = true),
    CONTAINER("container", showsSlots = true),
    CRAFTING("crafting", showsSlots = true),
    FURNACE("furnace", showsSlots = true),
    CHAT("chat", showsHud = true),
    DEATH("death"),
    PAUSE("pause"),
    MENU("menu"),
    OTHER("other"),
}

/** The HUD as drawn. Each number is null while the game does not draw it. */
class Hud(
    /** Hearts drawn, in half-hearts: 20 is a full bar. */
    val health: Int?,
    /** Food drawn, in half-shanks: 20 is a full bar. Not drawn while riding a mount that has a health bar. */
    val hunger: Int?,
    /** Armor points drawn. Not drawn at 0. */
    val armor: Int?,
    /** Air bubbles drawn, 0..10. Only underwater or while air is below full. */
    val air: Int?,
    /** The number above the experience bar. Not drawn at 0. */
    val experienceLevel: Int?,
) {
    fun isEmpty() = listOfNotNull(health, hunger, armor, air, experienceLevel).isEmpty()

    fun wire(): Map<String, Any> = buildMap {
        health?.let { put("health", it) }
        hunger?.let { put("hunger", it) }
        armor?.let { put("armor", it) }
        air?.let { put("air", it) }
        experienceLevel?.let { put("experience_level", it) }
    }
}

/** A hotbar stack as drawn: its displayed name, its size and, while the item's durability bar is drawn, how full the bar is, from 0 to 1 in its 13 steps. */
class HotbarStack(val name: String, val count: Int, val durability: Double?) {
    init {
        require(count > 0) { "a stack has at least one item" }
        require(durability == null || durability in 0.0..1.0) { "durability is a fraction of the bar" }
    }

    fun wire(): Map<String, Any> = linkedMapOf<String, Any>("name" to name, "count" to count).also { out -> durability?.let { out["durability"] = it } }

    companion object {
        const val BAR_STEPS = 13

        /** [barWidth] is the drawn bar's width in its [BAR_STEPS] steps; no bar is drawn unless [barVisible]. */
        fun of(name: String, count: Int, barVisible: Boolean, barWidth: Int): HotbarStack =
            HotbarStack(name, count, if (barVisible) Math.round(barWidth.coerceIn(0, BAR_STEPS) * 100.0 / BAR_STEPS) / 100.0 else null)
    }
}

/** The hotbar as drawn: its nine slots left to right, null where empty, and the [selected] one. Nothing else of the inventory is on screen. */
class Hotbar(val slots: List<HotbarStack?>, val selected: Int) {
    init {
        require(slots.size == SIZE) { "the hotbar has $SIZE slots" }
        require(selected in 0 until SIZE) { "the selected slot is one of the $SIZE" }
    }

    fun wire(): Map<String, Any> = linkedMapOf("selected" to selected, "slots" to slots.map { it?.wire() })

    companion object {
        const val SIZE = 9

        /** The hotbar the screen draws: none on a screen that covers the HUD, while the HUD is hidden (F1), or in spectator mode, which draws no hotbar. */
        fun drawn(kind: ScreenKind, hudHidden: Boolean, spectator: Boolean, read: () -> Hotbar): Hotbar? =
            if (kind.showsHud && !hudHidden && !spectator) read() else null
    }
}

/** The part of a menu a slot belongs to, from the container behind the slot, so every menu names it the same way. */
enum class SlotGroup(val wire: String) {
    HOTBAR("hotbar"),
    INVENTORY("inventory"),
    /** 0 is the feet, 3 the head. */
    ARMOR("armor"),
    OFFHAND("offhand"),
    CRAFTING("crafting"),
    RESULT("result"),
    /** Any other container: a chest, a furnace, a hopper. */
    CONTAINER("container"),
}

/** Where a slot sits: its [group] and its [index] within the group, counted from 0 in the container's own order (row by row for a grid). */
data class SlotPlace(val group: SlotGroup, val index: Int) {
    init {
        require(index >= 0) { "a slot's index in its group is not negative" }
    }

    companion object {
        /** A slot of the player's own inventory, by its index there: the hotbar first, then the rest of the inventory, the armor and the off hand. */
        fun ofPlayerInventory(containerSlot: Int): SlotPlace =
            when {
                containerSlot < HOTBAR_SIZE -> SlotPlace(SlotGroup.HOTBAR, containerSlot)
                containerSlot < ARMOR_START -> SlotPlace(SlotGroup.INVENTORY, containerSlot - HOTBAR_SIZE)
                containerSlot == OFFHAND_SLOT -> SlotPlace(SlotGroup.OFFHAND, 0)
                else -> SlotPlace(SlotGroup.ARMOR, containerSlot - ARMOR_START)
            }

        private const val HOTBAR_SIZE = 9
        private const val ARMOR_START = 36
        private const val OFFHAND_SLOT = 40
    }
}

/** What a stack shows: its displayed name and its size. */
class Stack(val name: String, val count: Int) {
    init {
        require(count > 0) { "a stack has at least one item" }
    }

    fun wire(): Map<String, Any> = linkedMapOf("name" to name, "count" to count)
}

/** A visible active slot. [index] is its menu position, [place] its group and index there; empty slots have count 0 and no [name]. */
class SlotItem(val index: Int, val place: SlotPlace, val name: String?, val count: Int) {
    init {
        require(count >= 0 && ((name == null) == (count == 0))) { "an empty slot has count 0 and no name" }
    }

    fun wire(): Map<String, Any> =
        linkedMapOf<String, Any>("index" to index, "group" to place.group.wire, "group_index" to place.index).also { out ->
            name?.let { out["name"] = it }
            out["count"] = count
        }
}

/** One snapshot of the screen. The init block holds each field to the kinds that may show it. */
class ScreenReport(
    val kind: ScreenKind,
    /** The open screen's title; null with no screen. */
    val title: String?,
    val hud: Hud?,
    /** Non-null exactly when [ScreenKind.showsSlots]. */
    val slots: List<SlotItem>?,
    /** The stack on the mouse cursor, drawn under it; only on slot screens, null while nothing is carried. */
    val carried: Stack? = null,
    /** Only where the HUD may show; see [Hotbar.drawn]. */
    val hotbar: Hotbar? = null,
    val screenId: Long,
) {
    init {
        require(screenId > 0) { "screen identity must be positive" }
        require(kind != ScreenKind.WORLD || title == null) { "no screen is open in the world" }
        require(hud == null || (kind.showsHud && !hud.isEmpty())) { "no HUD to report for $kind" }
        require(hotbar == null || kind.showsHud) { "no hotbar is drawn on $kind" }
        require((slots != null) == kind.showsSlots) { "slots are reported exactly for slot screens, not $kind" }
        require(carried == null || kind.showsSlots) { "nothing is carried outside a slot screen, as on $kind" }
    }

    fun wire(): Map<String, Any> =
        linkedMapOf<String, Any>("screen" to kind.wire, "screen_id" to screenId).also { out ->
            title?.let { out["title"] = it }
            hud?.let { out["hud"] = it.wire() }
            hotbar?.let { out["hotbar"] = it.wire() }
            slots?.let { out["slots"] = it.map(SlotItem::wire) }
            carried?.let { out["carried"] = it.wire() }
        }
}
