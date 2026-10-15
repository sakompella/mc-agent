package dev.lamo

import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue

class TrackedPlayersPropertiesTest {
    private val paddedName = fromRegex("[ ]{0,2}[A-Za-z0-9_]{0,16}[ ]{0,2}")

    @HegelTest
    fun everyNonBlankNameIsTrackedInAnyCaseAndNothingElseIs(tc: TestCase) {
        val configured = tc.draw(lists(paddedName).maxSize(6))
        val tracked = TrackedPlayers.of(configured)
        val bare = configured.map { it.trim() }.filter { it.isNotEmpty() }
        bare.forEach {
            assertTrue(tracked.has(it) && tracked.has(it.uppercase()) && tracked.has(it.lowercase()), it)
        }
        assertEquals(bare.map { it.lowercase() }.toSet(), tracked.names)
    }
}
