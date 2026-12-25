package dev.lamo

import dev.lamo.StallWatch.Event.Hung
import dev.lamo.StallWatch.Event.NeverTicked
import dev.lamo.StallWatch.Event.Resumed
import dev.lamo.StallWatch.Event.Stalled
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class StallWatchTest {
    private val watch = StallWatch(stallMs = 10_000, hungMs = 60_000, pauseMs = 5_000, startMs = 300_000)

    /** Checks once a second from [from] to [to] with the latest tick at [tick], and returns what they reported. */
    private fun checks(tick: Long?, from: Long, to: Long) = (from..to step 1_000).mapNotNull { watch.check(tick, it) }

    @Test
    fun aStallIsReportedOnceAndItsEndWithItsLength() {
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 1_000, to = 30_000))
        assertEquals(Resumed(31_000), watch.check(31_000, 31_050))
        assertNull(watch.check(31_950, 32_000))
    }

    @Test
    fun aStallThatLastsIsReportedHungOnce() {
        assertEquals(listOf(Stalled(10_000), Hung(60_000)), checks(tick = 0, from = 1_000, to = 120_000))
    }

    @Test
    fun aStallThatEndsBeforeTheHungAgeIsNeverHung() {
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 1_000, to = 59_000))
        assertEquals(Resumed(59_500), watch.check(59_500, 59_600))
        assertEquals(emptyList<StallWatch.Event>(), checks(tick = 59_500, from = 60_000, to = 69_000))
    }

    @Test
    fun aStoppedProcessIsNotHung() {
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 1_000, to = 30_000))
        assertNull(watch.check(0, 200_000))
        assertEquals(emptyList<StallWatch.Event>(), checks(tick = 0, from = 201_000, to = 250_000))
    }

    @Test
    fun aClientThatHasNotTickedIsReportedOnceItsStartTookTooLong() {
        assertEquals(emptyList<StallWatch.Event>(), checks(tick = null, from = 1_000, to = 300_000))
        assertEquals(listOf(NeverTicked(300_000)), checks(tick = null, from = 301_000, to = 400_000))
    }

    @Test
    fun aStoppedProcessIsNotAStall() {
        assertNull(watch.check(0, 1_000))
        assertNull(watch.check(0, 60_000))
        assertEquals(listOf(Stalled(10_000)), checks(tick = 0, from = 61_000, to = 75_000))
    }
}
