package dev.lamo

import dev.lamo.StallWatch.Event.Resumed
import dev.lamo.StallWatch.Event.Stalled
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class StallWatchTest {
    private val watch = StallWatch(stallMs = 10_000, pauseMs = 5_000)

    /** Checks once a second from [from] to [to] with the latest tick at [tick], and returns what they reported. */
    private fun checks(tick: Long?, from: Long, to: Long) = (from..to step 1_000).mapNotNull { watch.check(tick, it) }

    @Test
    fun aStallIsReportedOnceAndItsEndWithItsLength() {
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 1_000, to = 30_000))
        assertEquals(Resumed(31_000), watch.check(31_000, 31_050))
        assertNull(watch.check(31_950, 32_000))
    }

    @Test
    fun nothingIsReportedBeforeTheFirstTick() {
        assertEquals(emptyList<StallWatch.Event>(), checks(tick = null, from = 1_000, to = 30_000))
    }

    @Test
    fun aStoppedProcessIsNotAStall() {
        assertNull(watch.check(0, 1_000))
        assertNull(watch.check(0, 60_000))
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 61_000, to = 75_000))
    }
}
