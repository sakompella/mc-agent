package dev.clef.bridge

import dev.clef.bridge.Action.FORWARD
import dev.clef.bridge.Action.JUMP
import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.constraints.LongRange
import net.jqwik.api.constraints.Size
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class HoldExpiryTest {
    private val watchdog = HoldExpiry.WATCHDOG_MS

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

    @Property
    fun aHeldKeyIsReleasedExactlyWhenItsDeadlineOrTheWatchdogPasses(
        @ForAll @LongRange(min = 0, max = 1_000_000) start: Long,
        @ForAll @LongRange(min = 0, max = InputRequest.MAX_HOLD_MS) holdMs: Long,
        @ForAll nearWatchdog: Boolean,
        @ForAll @LongRange(min = -2, max = 2) nudge: Long,
    ) {
        val holds = HoldExpiry<Action>(start)
        holds.hold(FORWARD, start, holdMs)
        val wait = maxOf(0, (if (nearWatchdog || holdMs == 0L) watchdog else holdMs) + nudge)
        val due = (holdMs > 0 && wait >= holdMs) || wait > watchdog
        assertEquals(if (due) listOf(FORWARD) else emptyList<Action>(), holds.expire(start + wait))
        assertEquals(!due, FORWARD in holds.held)
    }

    @Property
    fun expireSplitsHeldKeysWithoutLosingAny(
        @ForAll @Size(max = 22) deadlines: Map<Action, @LongRange(min = 0, max = InputRequest.MAX_HOLD_MS) Long>,
        @ForAll @LongRange(min = 0, max = 10_000) now: Long,
    ) {
        val holds = HoldExpiry<Action>(0)
        deadlines.forEach { (action, holdMs) -> holds.hold(action, 0, holdMs) }
        val expired = holds.expire(now)
        assertEquals(expired.size, expired.toSet().size)
        assertTrue(expired.none { it in holds.held })
        assertEquals(deadlines.keys, expired.toSet() + holds.held)
    }

    @Property
    fun theWatchdogReleasesEverythingOnceInputStops(
        @ForAll @Size(min = 1, max = 22) held: Set<@JvmSuppressWildcards Action>,
        @ForAll @LongRange(min = 0, max = 1_000_000) lastInput: Long,
        @ForAll @LongRange(min = HoldExpiry.WATCHDOG_MS + 1, max = 100_000) silence: Long,
    ) {
        val holds = HoldExpiry<Action>(0)
        held.forEach { holds.hold(it, 0, 0) }
        holds.noteInput(lastInput)
        assertEquals(held, holds.expire(lastInput + silence).toSet())
        assertTrue(holds.held.isEmpty())
    }
}
