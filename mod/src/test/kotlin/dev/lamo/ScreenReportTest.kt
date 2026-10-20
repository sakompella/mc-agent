package dev.lamo

import com.google.gson.Gson
import com.google.gson.JsonObject
import dev.hegel.Generators.integers
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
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
    )

    private fun json(report: ScreenReport) = Gson().toJsonTree(report.wire()).asJsonObject

    private fun keys(json: JsonObject) = json.keySet()

    @Test
    fun everyKindUsesOnlyTheAllowedKeys() {
        val allowed = setOf("screen", "title", "hud", "slots")
        for (kind in ScreenKind.entries) {
            val keys = keys(json(report(kind)))
            assertTrue(allowed.containsAll(keys), "$kind has keys outside the allowed set: $keys")
        }
    }

    @Test
    fun theWorldWithAFullHudHasExactlyTheseKeys() {
        val world = json(report(ScreenKind.WORLD))
        assertEquals(setOf("screen", "hud"), keys(world))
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
        assertEquals(setOf("screen", "title", "hud", "slots"), union)
    }

    @HegelTest
    fun emptySlotsOfferADestinationWithoutAnItemName(tc: TestCase) {
        val index = tc.draw(integers().min(0).max(999), "index")
        val report = ScreenReport(ScreenKind.INVENTORY, "Inventory", null, listOf(SlotItem(index, null, 0)))
        val slot = json(report).getAsJsonArray("slots")[0].asJsonObject
        assertEquals(setOf("index", "count"), keys(slot))
        assertEquals(index, slot["index"].asInt)
        assertEquals(0, slot["count"].asInt)
    }

    @HegelTest
    fun occupiedSlotsKeepTheirWireFields(tc: TestCase) {
        val index = tc.draw(integers().min(0).max(999), "index")
        val name = tc.draw(text(), "name")
        val count = tc.draw(integers().min(1), "count")
        val wire = SlotItem(index, name, count).wire()
        assertEquals(linkedMapOf("index" to index, "name" to name, "count" to count), wire)
        assertEquals(listOf("index", "name", "count"), wire.keys.toList())
    }

    @Test
    fun anAddedPropertyFailsUntilItIsReviewed() {
        fun fields(type: Class<*>) = type.declaredFields.map { it.name }.toSet()
        assertEquals(setOf("kind", "title", "hud", "slots"), fields(ScreenReport::class.java))
        assertEquals(setOf("health", "hunger", "armor", "air", "experienceLevel"), fields(Hud::class.java))
        assertEquals(setOf("index", "name", "count"), fields(SlotItem::class.java))
    }

    @Test
    fun aKindCarriesOnlyTheFieldsItMayShow() {
        for (kind in ScreenKind.entries) {
            val okHud = fullHud.takeIf { kind.showsHud }
            val okSlots = slots.takeIf { kind.showsSlots }
            if (!kind.showsHud) assertThrows<IllegalArgumentException>("$kind hud") { ScreenReport(kind, null, fullHud, okSlots) }
            if (kind.showsSlots) assertThrows<IllegalArgumentException>("$kind without slots") { ScreenReport(kind, null, okHud, null) }
            else assertThrows<IllegalArgumentException>("$kind slots") { ScreenReport(kind, null, okHud, slots) }
        }
    }

    @Test
    fun theWorldHasNoTitleAndAnEmptyHudIsNotReported() {
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, "Title", null, null) }
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, null, Hud(null, null, null, null, null), null) }
    }

    @Test
    fun aHudHidesWhatTheGameDoesNotDraw() {
        val bare = ScreenReport(ScreenKind.WORLD, null, Hud(health = 20, hunger = 20, armor = null, air = null, experienceLevel = null), null)
        assertEquals(setOf("health", "hunger"), keys(json(bare).getAsJsonObject("hud")))
        assertEquals(setOf("screen"), keys(json(ScreenReport(ScreenKind.WORLD, null, null, null))))
    }
}
