package dev.lamo

/**
 * What GET /screen may say about the player's screen (ADR-0030).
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

/** The HUD as drawn. Each number is null while the game does not draw it. The hotbar stays in the frame only. */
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

/** A visible active slot. [index] is its menu position; empty slots have count 0 and no [name]. */
class SlotItem(val index: Int, val name: String?, val count: Int) {
    init {
        require(count >= 0 && ((name == null) == (count == 0))) { "an empty slot has count 0 and no name" }
    }

    fun wire(): Map<String, Any> = linkedMapOf<String, Any>("index" to index).also { out ->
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
) {
    init {
        require(kind != ScreenKind.WORLD || title == null) { "no screen is open in the world" }
        require(hud == null || (kind.showsHud && !hud.isEmpty())) { "no HUD to report for $kind" }
        require((slots != null) == kind.showsSlots) { "slots are reported exactly for slot screens, not $kind" }
    }

    fun wire(): Map<String, Any> = linkedMapOf<String, Any>("screen" to kind.wire).also { out ->
        title?.let { out["title"] = it }
        hud?.let { out["hud"] = it.wire() }
        slots?.let { out["slots"] = it.map(SlotItem::wire) }
    }
}
