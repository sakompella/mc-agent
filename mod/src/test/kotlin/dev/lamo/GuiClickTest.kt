package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.longs
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class GuiClickTest {
    private val sizes = integers().min(1).max(4000)

    @HegelTest
    fun aClickIsAppliedOnlyWhenAScreenIsOpenAndItIsTheScreenTheClickNames(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val open: Long? = when (tc.draw(sampledFrom(listOf("none", "same", "other")), "open")) {
            "none" -> null
            "same" -> click.screen
            else -> click.screen + tc.draw(longs().min(1).max(1000), "other")
        }
        val press = GuiClick.decide(click, open, tc.draw(sizes, "width"), tc.draw(sizes, "height"))
        assertEquals(open != null && open == click.screen, press != null)
    }

    @HegelTest
    fun theClickLandsInsideTheScaledScreenWithTheButtonAndTheShiftOfTheRequest(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val width = tc.draw(sizes, "width")
        val height = tc.draw(sizes, "height")
        val press = checkNotNull(GuiClick.decide(click, click.screen, width, height))
        assertTrue(press.x in 0.0..width.toDouble() && press.y in 0.0..height.toDouble())
        assertEquals(click.button.glfw, press.button)
        assertEquals(if (click.shift) GuiClick.MOD_SHIFT else 0, press.modifiers)
    }

    @Test
    fun aFractionIsMultipliedByTheGuiScaledSize() {
        val press = GuiClick.decide(ClickRequest(0.5, 0.25, ClickButton.RIGHT, shift = true, screen = 3), 3, 400, 240)
        assertEquals(GuiPress(200.0, 60.0, button = 1, modifiers = 1), press)
        assertNull(GuiClick.decide(ClickRequest(0.5, 0.25, ClickButton.LEFT, shift = false, screen = 3), 4, 400, 240))
    }
}
