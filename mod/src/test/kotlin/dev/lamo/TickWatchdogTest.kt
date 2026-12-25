package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.slf4j.LoggerFactory

class TickWatchdogTest {
    private var now = 0L
    private var lastTick: Long? = 0L
    private val halts = mutableListOf<Int>()
    private val dumps = mutableListOf<String>()
    private val watchdog = TickWatchdog({ lastTick }, { now }, { "dump".also(dumps::add) }, halts::add, LoggerFactory.getLogger("lamo-test"))

    private fun checksUntil(end: Long) {
        while (now < end) {
            now += 1_000
            watchdog.check()
        }
    }

    @Test
    fun aClientThatTicksIsNeverHalted() {
        for (second in 1..120) {
            lastTick = second * 1_000L
            now = lastTick
            watchdog.check()
        }
        assertEquals(emptyList<Int>(), halts)
    }

    @Test
    fun aStallWritesTheThreadDumpAtOnceAndHaltsOnlyWhenItLasts() {
        checksUntil(59_000)
        assertEquals(listOf("dump"), dumps)
        assertEquals(emptyList<Int>(), halts)
        checksUntil(200_000)
        assertEquals(listOf(TickWatchdog.HUNG_EXIT_CODE), halts)
    }

    @Test
    fun aClientThatNeverTicksIsHaltedOnceAfterALongStart() {
        lastTick = null
        checksUntil(TickWatchdog.START_MS)
        assertEquals(emptyList<Int>(), halts)
        checksUntil(TickWatchdog.START_MS + 100_000)
        assertEquals(listOf(TickWatchdog.HUNG_EXIT_CODE), halts)
        assertEquals(listOf("dump"), dumps)
    }

    @Test
    fun aClientThatTicksAfterASlowStartIsNotHalted() {
        lastTick = null
        checksUntil(200_000)
        for (second in 201..600) {
            lastTick = second * 1_000L
            checksUntil(second * 1_000L)
        }
        assertEquals(emptyList<Int>(), halts)
    }

    @Test
    fun aStallThatEndsIsNotHalted() {
        checksUntil(59_000)
        lastTick = 59_500
        checksUntil(100_000)
        lastTick = 100_000
        checksUntil(150_000)
        assertEquals(emptyList<Int>(), halts)
    }
}
