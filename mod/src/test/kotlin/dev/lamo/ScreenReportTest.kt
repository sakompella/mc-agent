package dev.lamo

import com.google.gson.Gson
import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class ScreenReportTest {
    private val fullHud = Hud(health = 18, hunger = 17, armor = 5, air = 7, experienceLevel = 3)
    private val slots = listOf(SlotItem(9, "Oak Log", 12))

    private fun report(kind: ScreenKind) = ScreenReport(
        kind,
        title = if (kind == ScreenKind.WORLD) null else "A title",
        hud = if (kind.showsHud) fullHud else null,
        slots = if (kind.showsSlots) slots else null,
        chat = if (kind.showsChat) listOf("<lamo> hi") else null,
    )

    private fun json(report: ScreenReport) = Gson().toJsonTree(report.wire()).asJsonObject

    private fun keys(json: JsonObject) = json.keySet()

    @Test
    fun everyKindUsesOnlyTheAllowedKeys() {
        val allowed = setOf("screen", "title", "hud", "slots", "chat")
        for (kind in ScreenKind.entries) {
            val keys = keys(json(report(kind)))
            assertTrue(allowed.containsAll(keys), "$kind has keys outside the allowed set: $keys")
        }
    }

    @Test
    fun theWorldWithAFullHudHasExactlyTheseKeys() {
        val world = json(report(ScreenKind.WORLD))
        assertEquals(setOf("screen", "hud", "chat"), keys(world))
        assertEquals(setOf("health", "hunger", "armor", "air", "experience_level"), keys(world.getAsJsonObject("hud")))
    }

    @Test
    fun anInventoryHasExactlyTheseKeys() {
        val inventory = json(report(ScreenKind.INVENTORY))
        assertEquals(setOf("screen", "title", "slots"), keys(inventory))
        assertEquals(setOf("index", "name", "count"), keys(inventory.getAsJsonArray("slots")[0].asJsonObject))
    }

    @Test
    fun theKeysOfAllKindsTogetherAreTheAllowedSet() {
        val union = ScreenKind.entries.flatMapTo(HashSet()) { keys(json(report(it))) }
        assertEquals(setOf("screen", "title", "hud", "slots", "chat"), union)
    }

    @Test
    fun anAddedPropertyFailsUntilItIsReviewed() {
        fun fields(type: Class<*>) = type.declaredFields.map { it.name }.toSet()
        assertEquals(setOf("kind", "title", "hud", "slots", "chat"), fields(ScreenReport::class.java))
        assertEquals(setOf("health", "hunger", "armor", "air", "experienceLevel"), fields(Hud::class.java))
        assertEquals(setOf("index", "name", "count"), fields(SlotItem::class.java))
    }

    @Test
    fun aKindCarriesOnlyTheFieldsItMayShow() {
        for (kind in ScreenKind.entries) {
            val okHud = fullHud.takeIf { kind.showsHud }
            val okSlots = slots.takeIf { kind.showsSlots }
            val okChat = listOf("x").takeIf { kind.showsChat }
            if (!kind.showsHud) assertThrows<IllegalArgumentException>("$kind hud") { ScreenReport(kind, null, fullHud, okSlots, okChat) }
            if (kind.showsSlots) assertThrows<IllegalArgumentException>("$kind without slots") { ScreenReport(kind, null, okHud, null, okChat) }
            else assertThrows<IllegalArgumentException>("$kind slots") { ScreenReport(kind, null, okHud, slots, okChat) }
            if (kind.showsChat) assertThrows<IllegalArgumentException>("$kind without chat") { ScreenReport(kind, null, okHud, okSlots, null) }
            else assertThrows<IllegalArgumentException>("$kind chat") { ScreenReport(kind, null, okHud, okSlots, listOf("x")) }
        }
    }

    @Test
    fun theWorldHasNoTitleAndAnEmptyHudIsNotReported() {
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, "Title", null, null, emptyList()) }
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, null, Hud(null, null, null, null, null), null, emptyList()) }
    }

    @Test
    fun aHudHidesWhatTheGameDoesNotDraw() {
        val bare = ScreenReport(ScreenKind.WORLD, null, Hud(health = 20, hunger = 20, armor = null, air = null, experienceLevel = null), null, emptyList())
        assertEquals(setOf("health", "hunger"), keys(json(bare).getAsJsonObject("hud")))
        assertEquals(setOf("screen", "chat"), keys(json(ScreenReport(ScreenKind.WORLD, null, null, null, emptyList()))))
    }
}
