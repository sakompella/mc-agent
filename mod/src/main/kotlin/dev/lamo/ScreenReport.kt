package dev.lamo

/**
 * What GET /screen may say about the player's screen (ADR-0001).
 *
 * This file is the whole allow-list. A field that is not a property of [ScreenReport], [Hud] or [SlotItem]
 * and not written by their `wire` functions cannot reach the wire, so coordinates, facing, the targeted block
 * or entity, entity data, debug-screen data and server data have no place to go. A field that is on screen only
 * sometimes is null or absent the rest of the time.
 */
enum class ScreenKind(
    val wire: String,
    /** The HUD is drawn and not covered. */
    val showsHud: Boolean = false,
    /** Inventory or container slots are drawn. */
    val showsSlots: Boolean = false,
    /** Chat lines are drawn: the HUD overlay or the open chat screen. */
    val showsChat: Boolean = false,
) {
    WORLD("world", showsHud = true, showsChat = true),
    INVENTORY("inventory", showsSlots = true),
    CONTAINER("container", showsSlots = true),
    CRAFTING("crafting", showsSlots = true),
    FURNACE("furnace", showsSlots = true),
    CHAT("chat", showsHud = true, showsChat = true),
    DEATH("death"),
    PAUSE("pause"),
    MENU("menu"),
    OTHER("other"),
}

/** The HUD as drawn. Each number is null while the game does not draw it. No hotbar (owner rule). */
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

/** A slot that shows an item. [index] is the slot's position in the open screen's menu. [name] is the item name as displayed. */
class SlotItem(val index: Int, val name: String, val count: Int) {
    fun wire(): Map<String, Any> = linkedMapOf("index" to index, "name" to name, "count" to count)
}

/** One snapshot of the screen. The init block holds each field to the kinds that may show it. */
class ScreenReport(
    val kind: ScreenKind,
    /** The open screen's title; null with no screen. */
    val title: String?,
    val hud: Hud?,
    /** Non-null exactly when [ScreenKind.showsSlots]. */
    val slots: List<SlotItem>?,
    /** Non-null exactly when [ScreenKind.showsChat]. Text only, newest last. */
    val chat: List<String>?,
) {
    init {
        require(kind != ScreenKind.WORLD || title == null) { "no screen is open in the world" }
        require(hud == null || (kind.showsHud && !hud.isEmpty())) { "no HUD to report for $kind" }
        require((slots != null) == kind.showsSlots) { "slots are reported exactly for slot screens, not $kind" }
        require((chat != null) == kind.showsChat) { "chat is reported exactly where chat is drawn, not $kind" }
    }

    fun wire(): Map<String, Any> = linkedMapOf<String, Any>("screen" to kind.wire).also { out ->
        title?.let { out["title"] = it }
        hud?.let { out["hud"] = it.wire() }
        slots?.let { out["slots"] = it.map(SlotItem::wire) }
        chat?.let { out["chat"] = it }
    }
}
