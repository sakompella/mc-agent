package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.longs
import dev.hegel.Generators.maps
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.sets
import dev.hegel.HegelTest
import dev.hegel.TestCase
import dev.lamo.Action.FORWARD
import dev.lamo.Action.JUMP
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class HoldExpiryTest {
    private val watchdog = HoldExpiry.WATCHDOG_MS
    private val actions = sampledFrom(Action.entries)
    private val holdMsRange = longs().min(0).max(InputRequest.MAX_HOLD_MS)

    @Test
    fun keyExpiresAtItsDeadline() {
        val holds = HoldExpiry<Action>(0)
        assertTrue(holds.hold(FORWARD, 100, 250))
        assertEquals(emptyList<Action>(), holds.expire(349))
        assertEquals(listOf(FORWARD), holds.expire(350))
        assertTrue(holds.held.isEmpty())
    }

    @Test
    fun holdWithoutDeadlineLastsUntilTheWatchdog() {
        val holds = HoldExpiry<Action>(0)
        holds.hold(FORWARD, 0, 0)
        assertEquals(emptyList<Action>(), holds.expire(watchdog))
        assertEquals(listOf(FORWARD), holds.expire(watchdog + 1))
    }

    @Test
    fun watchdogReleasesKeysWithFarDeadlines() {
        val holds = HoldExpiry<Action>(0)
        holds.hold(FORWARD, 0, InputRequest.MAX_HOLD_MS)
        holds.hold(JUMP, 0, 0)
        assertEquals(2, holds.expire(watchdog + 1).size)
    }

    @Test
    fun inputResetsTheWatchdog() {
        val holds = HoldExpiry<Action>(0)
        holds.hold(FORWARD, 0, 0)
        holds.noteInput(watchdog)
        assertEquals(emptyList<Action>(), holds.expire(2 * watchdog))
    }

    @Test
    fun holdingAgainMovesTheDeadline() {
        val holds = HoldExpiry<Action>(0)
        assertTrue(holds.hold(FORWARD, 0, 250))
        assertFalse(holds.hold(FORWARD, 200, 250))
        assertEquals(emptyList<Action>(), holds.expire(300))
        assertEquals(listOf(FORWARD), holds.expire(450))
    }

    @Test
    fun explicitReleaseForgetsTheDeadline() {
        val holds = HoldExpiry<Action>(0)
        holds.hold(FORWARD, 0, 250)
        holds.release(FORWARD)
        assertEquals(emptyList<Action>(), holds.expire(1000))
    }

    @HegelTest
    fun aHeldKeyIsReleasedExactlyWhenItsDeadlineOrTheWatchdogPasses(tc: TestCase) {
        val start = tc.draw(longs().min(0).max(1_000_000), "start")
        val holdMs = tc.draw(holdMsRange, "holdMs")
        val nearWatchdog = tc.draw(booleans(), "nearWatchdog")
        val nudge = tc.draw(longs().min(-2).max(2), "nudge")
        val holds = HoldExpiry<Action>(start)
        holds.hold(FORWARD, start, holdMs)
        val wait = maxOf(0, (if (nearWatchdog || holdMs == 0L) watchdog else holdMs) + nudge)
        val due = (holdMs > 0 && wait >= holdMs) || wait > watchdog
        assertEquals(if (due) listOf(FORWARD) else emptyList<Action>(), holds.expire(start + wait))
        assertEquals(!due, FORWARD in holds.held)
    }

    @HegelTest
    fun expireSplitsHeldKeysWithoutLosingAny(tc: TestCase) {
        val deadlines = tc.draw(maps(actions, holdMsRange).maxSize(Action.entries.size), "deadlines")
        val now = tc.draw(longs().min(0).max(10_000), "now")
        val holds = HoldExpiry<Action>(0)
        deadlines.forEach { (action, holdMs) -> holds.hold(action, 0, holdMs) }
        val expired = holds.expire(now)
        assertEquals(expired.size, expired.toSet().size)
        assertTrue(expired.none { it in holds.held })
        assertEquals(deadlines.keys, expired.toSet() + holds.held)
    }

    @HegelTest
    fun theWatchdogReleasesEverythingOnceInputStops(tc: TestCase) {
        val held = tc.draw(sets(actions).minSize(1).maxSize(Action.entries.size), "held")
        val lastInput = tc.draw(longs().min(0).max(1_000_000), "lastInput")
        val silence = tc.draw(longs().min(HoldExpiry.WATCHDOG_MS + 1).max(100_000), "silence")
        val holds = HoldExpiry<Action>(0)
        held.forEach { holds.hold(it, 0, 0) }
        holds.noteInput(lastInput)
        assertEquals(held, holds.expire(lastInput + silence).toSet())
        assertTrue(holds.held.isEmpty())
    }
}
