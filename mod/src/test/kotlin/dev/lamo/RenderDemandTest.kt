package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue

class RenderDemandTest {
    private enum class Event {
        INPUT,
        SCREEN,
        WANT,
        NOTHING,
    }

    private val cycleNanos = 1_000_000_000L / 120
    private val baselineNanos = 1_000_000_000L / 5

    @HegelTest
    fun everyInputScreenChangeAndWantDrawsAtTheNextCycleAndIdleCyclesKeepTheBaseline(tc: TestCase) {
        val events = tc.draw(lists(sampledFrom(Event.entries)).maxSize(400), "events")
        val jitter = tc.draw(lists(integers().min(0).max(4_000_000)).minSize(events.size).maxSize(events.size), "jitter")
        val demand = RenderDemand(RenderOnDemand(120, 5))
        var now = 0L
        var screen = 1L
        var lastDrawn: Long? = null
        for ((event, extra) in events.zip(jitter)) {
            when (event) {
                Event.INPUT -> demand.inputApplied()
                Event.SCREEN -> screen++
                Event.WANT -> demand.want()
                Event.NOTHING -> {}
            }
            val reason = demand.decide(now, screen)
            val first = lastDrawn == null
            when (event) {
                Event.INPUT -> assertEquals(RenderDemand.Reason.INPUT, reason)
                Event.SCREEN -> assertEquals(RenderDemand.Reason.SCREEN, reason)
                Event.WANT -> assertEquals(if (first) RenderDemand.Reason.SCREEN else RenderDemand.Reason.WANTED, reason)
                Event.NOTHING -> {
                    val since = lastDrawn?.let { now - it }
                    val expected = if (first) RenderDemand.Reason.SCREEN else RenderDemand.Reason.BASELINE.takeIf { since!! >= baselineNanos }
                    assertEquals(expected, reason, "since $since")
                }
            }
            if (reason != null) lastDrawn = now
            assertTrue(now - lastDrawn!! < baselineNanos, "a frame is drawn at least at the baseline rate")
            now += cycleNanos + extra
        }
    }

    @HegelTest
    fun drawnPerSecondIsTheDrawCountOfTheLastWholeSecond(tc: TestCase) {
        val draws = tc.draw(lists(sampledFrom(listOf(true, false))).minSize(1).maxSize(600), "draws")
        val demand = RenderDemand(RenderOnDemand(120, 1))
        var windowStart = 0L
        var counted = 0
        var lastWindow = 0
        for ((cycle, draw) in draws.withIndex()) {
            val now = cycle * cycleNanos
            if (now - windowStart >= 1_000_000_000L) {
                lastWindow = counted
                counted = 0
                windowStart = now
            }
            if (draw) demand.want()
            if (demand.decide(now, 1) != null) counted++
            assertEquals(lastWindow, demand.drawnPerSecond)
        }
    }
}
