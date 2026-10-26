package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.integers
import dev.hegel.Generators.longs
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import dev.lamo.ControlSession.Refusal
import dev.lamo.GuiClick.Decision
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class GuiClickTest {
    private val sizes = integers().min(1).max(4000)
    private val itemMenus = setOf(ScreenKind.INVENTORY, ScreenKind.CONTAINER, ScreenKind.CRAFTING, ScreenKind.FURNACE)

    private fun press(decision: Decision) = checkNotNull((decision as? Decision.Press)?.press)

    @HegelTest
    fun aClickIsAppliedOnlyWhenAScreenIsOpenItIsTheScreenTheClickNamesAndItsKindTakesIt(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val kind = tc.draw(sampledFrom(ScreenKind.entries), "kind")
        val open: Long? = when (tc.draw(sampledFrom(listOf("none", "same", "other")), "open")) {
            "none" -> null
            "same" -> click.screen
            else -> click.screen + tc.draw(longs().min(1).max(1000), "other")
        }
        val decision = GuiClick.decide(click, open, kind, tc.draw(sizes, "width"), tc.draw(sizes, "height"))
        val expected = when {
            open == null || open != click.screen -> Decision.Refused(Refusal.STALE_SCREEN)
            kind in itemMenus -> null
            else -> Decision.Refused(Refusal.SCREEN_NOT_CLICKABLE)
        }
        if (expected == null) assertInstanceOf(Decision.Press::class.java, decision) else assertEquals(expected, decision)
    }

    @HegelTest
    fun theClickLandsInsideTheScaledScreenWithTheButtonAndTheShiftOfTheRequest(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val width = tc.draw(sizes, "width")
        val height = tc.draw(sizes, "height")
        val press = press(GuiClick.decide(click, click.screen, ScreenKind.INVENTORY, width, height))
        assertTrue(press.x in 0.0..width.toDouble() && press.y in 0.0..height.toDouble())
        assertEquals(click.button.glfw, press.button)
        assertEquals(if (click.shift) GuiClick.MOD_SHIFT else 0, press.modifiers)
    }

    @HegelTest
    fun onTheDeathScreenOnlyAPointInsideTheRespawnButtonIsPressed(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val width = tc.draw(sizes, "width")
        val height = tc.draw(sizes, "height")
        val left = tc.draw(integers().min(0).max(width), "left").toDouble()
        val top = tc.draw(integers().min(0).max(height), "top").toDouble()
        val button = ScreenRect(left, top, left + tc.draw(integers().min(1).max(width), "buttonWidth"), top + tc.draw(integers().min(1).max(height), "buttonHeight"))
        val point = click.target as ClickTarget.Point
        val inside = button.contains(point.x * width, point.y * height)
        val decision = GuiClick.decide(click, click.screen, ScreenKind.DEATH, width, height, button)
        assertEquals(if (inside) GuiPress(point.x * width, point.y * height, click.button.glfw, if (click.shift) 1 else 0) else null, (decision as? Decision.Press)?.press)
        if (!inside) assertEquals(Decision.Refused(Refusal.SCREEN_NOT_CLICKABLE), decision)
    }

    @HegelTest
    fun theDeathScreenWithoutAButtonAndASlotTargetOnItTakeNoClick(tc: TestCase) {
        val width = tc.draw(sizes, "width")
        val height = tc.draw(sizes, "height")
        val point = tc.draw(clicks, "point")
        val slot = tc.draw(slotClicks, "slot")
        assertEquals(Decision.Refused(Refusal.SCREEN_NOT_CLICKABLE), GuiClick.decide(point, point.screen, ScreenKind.DEATH, width, height, null))
        val everywhere = ScreenRect(0.0, 0.0, width.toDouble(), height.toDouble())
        assertEquals(Decision.Refused(Refusal.SCREEN_NOT_CLICKABLE), GuiClick.decide(slot, slot.screen, ScreenKind.DEATH, width, height, everywhere) { GuiPoint(1.0, 1.0) })
    }

    @HegelTest
    fun slotResolutionHappensOnlyOnTheMatchingScreen(tc: TestCase) {
        val click = tc.draw(slotClicks, "click")
        val open: Long? = when (tc.draw(sampledFrom(listOf("none", "same", "other")), "open")) {
            "none" -> null
            "same" -> click.screen
            else -> click.screen + 1
        }
        val available = tc.draw(booleans(), "available")
        val point = GuiPoint(tc.draw(fractions) * 400, tc.draw(fractions) * 240)
        val resolved = mutableListOf<Int>()
        val decision = GuiClick.decide(click, open, ScreenKind.CONTAINER, 400, 240) { index ->
            resolved += index
            point.takeIf { available }
        }
        val matches = open == click.screen
        assertEquals(if (matches) listOf((click.target as ClickTarget.Slot).index) else emptyList<Int>(), resolved)
        assertEquals(
            if (matches && available) Decision.Press(GuiPress(point.x, point.y, click.button.glfw, if (click.shift) 1 else 0)) else Decision.Refused(Refusal.STALE_SCREEN),
            decision,
        )
    }

    @HegelTest
    fun aVisibleSlotCenterMatchesTheEquivalentPointClick(tc: TestCase) {
        val width = tc.draw(integers().min(16).max(4000), "width")
        val height = tc.draw(integers().min(16).max(4000), "height")
        val x = tc.draw(integers().min(0).max(width - 16), "x")
        val y = tc.draw(integers().min(0).max(height - 16), "y")
        val left = tc.draw(integers().min(-4000).max(4000), "left")
        val top = tc.draw(integers().min(-4000).max(4000), "top")
        val click = tc.draw(slotClicks, "click")
        val center = checkNotNull(ContainerSlots.center(left, top, x - left, y - top, width, height))
        assertEquals(GuiPoint(x + 8.0, y + 8.0), center)
        val point = click.copy(target = ClickTarget.Point(center.x / width, center.y / height))
        val slotPress = press(GuiClick.decide(click, click.screen, ScreenKind.CRAFTING, width, height) { center })
        val pointPress = press(GuiClick.decide(point, point.screen, ScreenKind.CRAFTING, width, height))
        assertEquals(pointPress.x, slotPress.x, 1e-9)
        assertEquals(pointPress.y, slotPress.y, 1e-9)
        assertEquals(pointPress.button, slotPress.button)
        assertEquals(pointPress.modifiers, slotPress.modifiers)
    }

    @HegelTest
    fun aSlotOutsideTheWindowHasNoCenter(tc: TestCase) {
        val left = tc.draw(integers(), "left")
        val top = tc.draw(integers(), "top")
        val x = tc.draw(integers(), "slotX")
        val y = tc.draw(integers(), "slotY")
        val width = tc.draw(sizes, "width")
        val height = tc.draw(sizes, "height")
        val absoluteX = left.toLong() + x
        val absoluteY = top.toLong() + y
        val visible = absoluteX >= 0 && absoluteY >= 0 && absoluteX + 16 <= width && absoluteY + 16 <= height
        assertEquals(visible, ContainerSlots.center(left, top, x, y, width, height) != null)
    }

    @Test
    fun onlyTheItemMenusTakeEveryClick() {
        assertEquals(itemMenus, ScreenKind.entries.filter { it.takesClicks }.toSet())
    }

    @Test
    fun aFractionIsMultipliedByTheGuiScaledSize() {
        val decision = GuiClick.decide(ClickRequest(ClickTarget.Point(0.5, 0.25), ClickButton.RIGHT, shift = true, screen = 3), 3, ScreenKind.FURNACE, 400, 240)
        assertEquals(Decision.Press(GuiPress(200.0, 60.0, button = 1, modifiers = 1)), decision)
        assertEquals(Decision.Refused(Refusal.STALE_SCREEN), GuiClick.decide(ClickRequest(ClickTarget.Point(0.5, 0.25), ClickButton.LEFT, shift = false, screen = 3), 4, ScreenKind.FURNACE, 400, 240))
    }
}
