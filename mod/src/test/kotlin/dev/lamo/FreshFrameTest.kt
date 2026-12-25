package dev.lamo

import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FreshFrameTest {
    private val wants = AtomicInteger()

    @Test
    fun aFrameCapturedInTheMillisecondOfALaterTickIsNotFresh() {
        // Captured at 1000 ms after tick 3; tick 4 lands at 1000 ms too, so the times say the frame is fresh and the counts say it is not.
        val newest = AtomicLong(3)
        val drawn = thread {
            Thread.sleep(20)
            newest.set(4)
        }
        val waited = awaitFrameAfterTick(4, newest::get, { wants.incrementAndGet() }, TIMEOUT)
        drawn.join()
        assertEquals(1, wants.get())
        assertTrue(waited in 1..<TIMEOUT, "waited for the frame of tick 4, not the timeout")
    }

    @Test
    fun aFrameCapturedAtTheLatestTickIsServedWithoutWaiting() {
        assertEquals(0, awaitFrameAfterTick(4, { 4 }, { wants.incrementAndGet() }, TIMEOUT))
        assertEquals(0, wants.get())
    }

    @Test
    fun noFreshFrameWaitsUntilTheTimeout() {
        assertTrue(awaitFrameAfterTick(1, { null }, { wants.incrementAndGet() }, 20_000_000) >= 20_000_000)
        assertEquals(1, wants.get())
    }

    @Test
    fun theNewestFrameOfAClientThatStoppedDrawingIsStaleOnceItsTickIs() {
        assertFalse(isStaleFrame(10_000, 10_000 + HealthAnswer.STALE_TICK_MS))
        assertTrue(isStaleFrame(10_000, 10_001 + HealthAnswer.STALE_TICK_MS))
    }

    private companion object {
        const val TIMEOUT = 5_000_000_000L
    }
}
