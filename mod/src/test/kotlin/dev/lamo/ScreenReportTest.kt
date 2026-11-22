package dev.lamo

import com.google.gson.Gson
import com.google.gson.JsonObject
import dev.hegel.Generators.booleans
import dev.hegel.Generators.integers
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import java.lang.reflect.Modifier
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class ScreenReportTest {
    private val fullHud = Hud(health = 18, hunger = 17, armor = 5, air = 7, experienceLevel = 3)
    private val slots = listOf(SlotItem(9, SlotPlace(SlotGroup.INVENTORY, 0), "oak_log", 12))
    private val hotbar = Hotbar(listOf(HotbarStack("stone_pickaxe", 1, 0.62)) + List(8) { null }, selected = 0)

    private fun report(kind: ScreenKind) =
        ScreenReport(
            kind,
            title = if (kind == ScreenKind.WORLD) null else "A title",
            hud = if (kind.showsHud) fullHud else null,
            slots = if (kind.showsSlots) slots else null,
            hotbar = if (kind.showsHud) hotbar else null,
            screenId = 42,
            effects = if (kind.showsEffects) listOf(Effect("Speed", 2)) else null,
            inventory = listOf(InventoryStack(SlotPlace(SlotGroup.ARMOR, 3), Stack("iron_helmet", 1))),
            sky = if (kind.showsHud) SkyTime.DUSK else null,
            weather = if (kind.showsHud) Weather.RAIN else null,
        )

    private fun json(report: ScreenReport) = Gson().toJsonTree(report.wire()).asJsonObject

    private fun keys(json: JsonObject) = json.keySet()

    @HegelTest
    fun screenIdentitySurvivesTheWire(tc: TestCase) {
        val id = tc.draw(integers().min(1), "screen identity").toLong()
        for (kind in ScreenKind.entries) {
            val report = ScreenReport(kind, null, null, if (kind.showsSlots) emptyList() else null, screenId = id)
            assertEquals(id, json(report)["screen_id"].asLong)
        }
    }

    @Test
    fun everyKindUsesOnlyTheAllowedKeys() {
        val allowed = setOf("screen_id", "screen", "title", "hud", "hotbar", "slots", "carried", "effects", "inventory", "sky", "weather")
        for (kind in ScreenKind.entries) {
            val keys = keys(json(report(kind)))
            assertTrue(allowed.containsAll(keys), "$kind has keys outside the allowed set: $keys")
        }
    }

    @Test
    fun theWorldWithAFullHudHasExactlyTheseKeys() {
        val world = json(report(ScreenKind.WORLD))
        assertEquals(setOf("screen_id", "screen", "hud", "hotbar", "effects", "inventory", "sky", "weather"), keys(world))
        assertEquals(setOf("name", "level"), keys(world.getAsJsonArray("effects")[0].asJsonObject))
        assertEquals(setOf("group", "group_index", "name", "count"), keys(world.getAsJsonArray("inventory")[0].asJsonObject))
        assertEquals(setOf("health", "hunger", "armor", "air", "experience_level"), keys(world.getAsJsonObject("hud")))
        assertEquals(setOf("selected", "slots"), keys(world.getAsJsonObject("hotbar")))
        assertEquals(setOf("name", "count", "durability"), keys(world.getAsJsonObject("hotbar").getAsJsonArray("slots")[0].asJsonObject))
    }

    @Test
    fun anInventoryHasExactlyTheseKeys() {
        val inventory = json(report(ScreenKind.INVENTORY))
        assertEquals(setOf("screen_id", "screen", "title", "slots", "effects", "inventory"), keys(inventory))
        assertEquals(setOf("index", "group", "group_index", "name", "count"), keys(inventory.getAsJsonArray("slots")[0].asJsonObject))
        val carrying = ScreenReport(ScreenKind.INVENTORY, "Crafting", null, slots, Stack("oak_log", 1), screenId = 42)
        assertEquals(setOf("name", "count"), keys(json(carrying).getAsJsonObject("carried")))
    }

    @Test
    fun theKeysOfAllKindsTogetherAreTheAllowedSet() {
        val union = ScreenKind.entries.flatMapTo(HashSet()) { keys(json(report(it))) }
        assertEquals(setOf("screen_id", "screen", "title", "hud", "hotbar", "slots", "effects", "inventory", "sky", "weather"), union)
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, null, fullHud, null, Stack("oak_log", 1), screenId = 42) }
    }

    @HegelTest
    fun emptySlotsOfferADestinationWithoutAnItemName(tc: TestCase) {
        val index = tc.draw(integers().min(0).max(999), "index")
        val report = ScreenReport(ScreenKind.INVENTORY, "Inventory", null, listOf(SlotItem(index, SlotPlace(SlotGroup.CONTAINER, 0), null, 0)), screenId = 42)
        val slot = json(report).getAsJsonArray("slots")[0].asJsonObject
        assertEquals(setOf("index", "group", "group_index", "count"), keys(slot))
        assertEquals(index, slot["index"].asInt)
        assertEquals(0, slot["count"].asInt)
    }

    @HegelTest
    fun occupiedSlotsKeepTheirWireFields(tc: TestCase) {
        val index = tc.draw(integers().min(0).max(999), "index")
        val name = tc.draw(text(), "name")
        val count = tc.draw(integers().min(1), "count")
        val wire = SlotItem(index, SlotPlace(SlotGroup.HOTBAR, 2), name, count).wire()
        assertEquals(linkedMapOf("index" to index, "group" to "hotbar", "group_index" to 2, "name" to name, "count" to count), wire)
        assertEquals(listOf("index", "group", "group_index", "name", "count"), wire.keys.toList())
    }

    @HegelTest
    fun everySlotOfThePlayersInventoryHasItsOwnPlaceInItsGroup(tc: TestCase) {
        val a = tc.draw(integers().min(0).max(40), "a")
        val b = tc.draw(integers().min(0).max(40), "b")
        val place = SlotPlace.ofPlayerInventory(a)
        val sizes = mapOf(SlotGroup.HOTBAR to 9, SlotGroup.INVENTORY to 27, SlotGroup.ARMOR to 4, SlotGroup.OFFHAND to 1)
        assertTrue(place.index < sizes.getValue(place.group), "$a is $place")
        assertEquals(a == b, place == SlotPlace.ofPlayerInventory(b))
    }

    /** The player's menu as vanilla lays it out: result, the 2x2 grid, armor head to feet, the inventory, the hotbar and the off hand. */
    private fun playerMenuPlace(menuIndex: Int): SlotPlace =
        when (menuIndex) {
            0 -> SlotPlace(SlotGroup.RESULT, 0)
            in 1..4 -> SlotPlace(SlotGroup.CRAFTING, menuIndex - 1)
            in 5..8 -> SlotPlace.ofPlayerInventory(39 - (menuIndex - 5))
            in 9..35 -> SlotPlace.ofPlayerInventory(menuIndex)
            in 36..44 -> SlotPlace.ofPlayerInventory(menuIndex - 36)
            else -> SlotPlace.ofPlayerInventory(40)
        }

    @Test
    fun thePlayersMenuWhileCraftingMatchesTheSharedFixture() {
        val stacks =
            mapOf(
                SlotPlace(SlotGroup.CRAFTING, 0) to Stack("oak_log", 1),
                SlotPlace(SlotGroup.RESULT, 0) to Stack("oak_planks", 4),
                SlotPlace(SlotGroup.HOTBAR, 0) to Stack("oak_log", 1),
            )
        val slots =
            (0..45).map { index ->
                val place = playerMenuPlace(index)
                val stack = stacks[place]
                SlotItem(index, place, stack?.name, stack?.count ?: 0)
            }
        val report = ScreenReport(ScreenKind.INVENTORY, "Crafting", null, slots, Stack("oak_log", 1), screenId = 42)
        val fixture = javaClass.getResource("/screen-inventory-crafting.json")!!.readText()
        val expected = Gson().fromJson(fixture, JsonObject::class.java).apply { addProperty("screen_id", 42) }
        assertEquals(expected, json(report))
    }

    @Test
    fun anAddedPropertyFailsUntilItIsReviewed() {
        fun fields(type: Class<*>) = type.declaredFields.filterNot { Modifier.isStatic(it.modifiers) }.map { it.name }.toSet()
        assertEquals(
            setOf("kind", "title", "hud", "slots", "carried", "hotbar", "screenId", "effects", "inventory", "sky", "weather"),
            fields(ScreenReport::class.java),
        )
        assertEquals(setOf("name", "level"), fields(Effect::class.java))
        assertEquals(setOf("place", "stack"), fields(InventoryStack::class.java))
        assertEquals(setOf("slots", "selected"), fields(Hotbar::class.java))
        assertEquals(setOf("name", "count", "durability"), fields(HotbarStack::class.java))
        assertEquals(setOf("health", "hunger", "armor", "air", "experienceLevel"), fields(Hud::class.java))
        assertEquals(setOf("index", "place", "name", "count"), fields(SlotItem::class.java))
        assertEquals(setOf("group", "index"), fields(SlotPlace::class.java))
        assertEquals(setOf("name", "count"), fields(Stack::class.java))
    }

    @Test
    fun aKindCarriesOnlyTheFieldsItMayShow() {
        for (kind in ScreenKind.entries) {
            val okHud = fullHud.takeIf { kind.showsHud }
            val okSlots = slots.takeIf { kind.showsSlots }
            if (!kind.showsHud) assertThrows<IllegalArgumentException>("$kind hud") { ScreenReport(kind, null, fullHud, okSlots, screenId = 42) }
            if (!kind.showsHud)
                assertThrows<IllegalArgumentException>("$kind hotbar") { ScreenReport(kind, null, null, okSlots, hotbar = hotbar, screenId = 42) }
            if (kind.showsSlots) assertThrows<IllegalArgumentException>("$kind without slots") { ScreenReport(kind, null, okHud, null, screenId = 42) }
            else assertThrows<IllegalArgumentException>("$kind slots") { ScreenReport(kind, null, okHud, slots, screenId = 42) }
        }
    }

    @Test
    fun theWorldHasNoTitleAndAnEmptyHudIsNotReported() {
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, "Title", null, null, screenId = 42) }
        assertThrows<IllegalArgumentException> { ScreenReport(ScreenKind.WORLD, null, Hud(null, null, null, null, null), null, screenId = 42) }
    }

    @Test
    fun aHudHidesWhatTheGameDoesNotDraw() {
        val bare = ScreenReport(ScreenKind.WORLD, null, Hud(health = 20, hunger = 20, armor = null, air = null, experienceLevel = null), null, screenId = 42)
        assertEquals(setOf("health", "hunger"), keys(json(bare).getAsJsonObject("hud")))
        assertEquals(setOf("screen", "screen_id"), keys(json(ScreenReport(ScreenKind.WORLD, null, null, null, screenId = 42))))
    }

    @HegelTest
    fun theHotbarIsReadOnlyWhileTheGameDrawsIt(tc: TestCase) {
        val kind = ScreenKind.entries[tc.draw(integers().min(0).max(ScreenKind.entries.size - 1), "kind")]
        val hudHidden = tc.draw(booleans(), "HUD hidden")
        val spectator = tc.draw(booleans(), "spectator")
        var reads = 0
        val drawn =
            Hotbar.drawn(kind, hudHidden, spectator) {
                reads += 1
                hotbar
            }
        val shown = kind.showsHud && !hudHidden && !spectator
        assertEquals(shown, drawn != null, "$kind, HUD hidden $hudHidden, spectator $spectator")
        assertEquals(if (shown) 1 else 0, reads)
    }

    @HegelTest
    fun theHotbarCarriesItsNineStacksAndTheSelectedSlot(tc: TestCase) {
        val stacks =
            List(Hotbar.SIZE) { slot ->
                if (tc.draw(booleans(), "slot $slot empty")) null
                else
                    HotbarStack.of(
                        tc.draw(text().minSize(1).maxSize(20), "name $slot"),
                        tc.draw(integers().min(1).max(99), "count $slot"),
                        tc.draw(booleans(), "bar $slot"),
                        tc.draw(integers().min(0).max(HotbarStack.BAR_STEPS), "bar width $slot"),
                    )
            }
        val selected = tc.draw(integers().min(0).max(8), "selected")
        val wire = json(ScreenReport(ScreenKind.WORLD, null, null, null, hotbar = Hotbar(stacks, selected), screenId = 42)).getAsJsonObject("hotbar")
        assertEquals(selected, wire["selected"].asInt)
        val slots = wire.getAsJsonArray("slots")
        assertEquals(Hotbar.SIZE, slots.size())
        for ((slot, stack) in stacks.withIndex()) {
            val sent = slots[slot]
            if (stack == null) {
                assertTrue(sent.isJsonNull, "slot $slot")
                continue
            }
            assertEquals(stack.name, sent.asJsonObject["name"].asString)
            assertEquals(stack.count, sent.asJsonObject["count"].asInt)
            assertEquals(stack.durability, sent.asJsonObject["durability"]?.asDouble)
        }
    }

    @HegelTest
    fun durabilityIsTheDrawnBarOnly(tc: TestCase) {
        val width = tc.draw(integers().min(0).max(HotbarStack.BAR_STEPS), "bar width")
        assertEquals(null, HotbarStack.of("iron_pickaxe", 1, barVisible = false, barWidth = width).durability)
        val durability = HotbarStack.of("iron_pickaxe", 1, barVisible = true, barWidth = width).durability!!
        assertTrue(durability in 0.0..1.0)
        assertEquals(width, Math.round(durability * HotbarStack.BAR_STEPS).toInt())
    }

    @HegelTest
    fun theSkyNamesThePartOfTheDayEveryTickFallsIn(tc: TestCase) {
        val day = tc.draw(integers().min(-1_000_000).max(1_000_000), "day").toLong()
        val tick = tc.draw(integers().min(0).max(23_999), "tick").toLong()
        val expected =
            when {
                tick < 12_000 -> SkyTime.DAY
                tick < 13_800 -> SkyTime.DUSK
                tick < 22_200 -> SkyTime.NIGHT
                else -> SkyTime.DAWN
            }
        assertEquals(expected, SkyTime.of(day * 24_000 + tick))
    }

    @Test
    fun noSkyIsReportedWhereTheWorldIsNotDrawnAndNoEffectsWhereTheyAreNot() {
        for (kind in ScreenKind.entries.filterNot { it.showsHud }) {
            val slots = if (kind.showsSlots) slots else null
            assertThrows<IllegalArgumentException>("$kind sky") { ScreenReport(kind, null, null, slots, screenId = 42, sky = SkyTime.DAY) }
            assertThrows<IllegalArgumentException>("$kind weather") { ScreenReport(kind, null, null, slots, screenId = 42, weather = Weather.CLEAR) }
        }
        for (kind in ScreenKind.entries.filterNot { it.showsEffects }) {
            val slots = if (kind.showsSlots) slots else null
            assertThrows<IllegalArgumentException>("$kind effects") { ScreenReport(kind, null, null, slots, screenId = 42, effects = emptyList()) }
        }
        assertThrows<IllegalArgumentException> { InventoryStack(SlotPlace(SlotGroup.CONTAINER, 0), Stack("oak_log", 1)) }
    }
}
