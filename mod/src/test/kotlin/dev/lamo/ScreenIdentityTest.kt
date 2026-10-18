package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue

class ScreenIdentityTest {
    @HegelTest
    fun theNumberChangesExactlyWhenTheScreenObjectChanges(tc: TestCase) {
        val screens: List<Any?> = listOf(null) + List(4) { Any() }
        val steps = tc.draw(lists(integers().min(0).max(screens.size - 1)).maxSize(40), "steps")
        val identity = ScreenIdentity()
        var shown: Any? = null
        var number = identity.observe(null)
        for (step in steps) {
            val screen = screens[step]
            val next = identity.observe(screen)
            assertEquals(screen !== shown, next != number)
            if (screen !== shown) assertTrue(next > number, "a screen that comes back is a new number, never an old one")
            shown = screen
            number = next
        }
    }
}
