package dev.lamo

import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.CountDownLatch
import java.util.logging.Logger
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class RecorderTest {
    @TempDir lateinit var dir: Path
    private lateinit var recorder: Recorder

    @BeforeEach
    fun open() {
        recorder = Recorder(dir, 1_000, Logger.getAnonymousLogger())
    }

    @AfterEach
    fun shut() {
        recorder.close()
    }

    private fun event(tick: Long, type: String) = Event(tick, 1_000 + tick, "lamo", type, mapOf("n" to tick))

    @Test
    fun aRunFileHoldsEveryEventInOrderAndIsCompleteWhenStopReturns() {
        val id = RunId("r1")
        recorder.startRun(id)
        repeat(500) { recorder.emit(event(it.toLong(), if (it % 2 == 0) "tick" else "damage")) }
        val summary = recorder.stopRun()
        val lines = Files.readAllLines(recorder.runFile(id))
        assertEquals(500, lines.size)
        assertEquals(500L, summary.events)
        assertEquals(mapOf("tick" to 250L, "damage" to 250L), summary.byType)
        assertTrue(lines.first().startsWith("""{"tick":0,"""))
        assertTrue(lines.last().startsWith("""{"tick":499,"""))
        assertEquals(Files.size(recorder.runFile(id)), summary.bytes)
    }

    @Test
    fun eventsAfterStopDoNotLandInTheClosedRun() {
        val id = RunId("r1")
        recorder.startRun(id)
        recorder.emit(event(1, "damage"))
        recorder.stopRun()
        recorder.emit(event(2, "damage"))
        recorder.startRun(RunId("r2"))
        recorder.stopRun()
        assertEquals(1, Files.readAllLines(recorder.runFile(id)).size)
    }

    @Test
    fun aSecondRunWhileOneIsOpenOrAReusedIdIsRefused() {
        recorder.startRun(RunId("r1"))
        assertThrows<IllegalStateException> { recorder.startRun(RunId("r2")) }
        recorder.stopRun()
        assertThrows<IllegalStateException> { recorder.startRun(RunId("r1")) }
        assertThrows<IllegalStateException> { recorder.stopRun() }
    }

    @Test
    fun aFullQueueDropsAndCountsInsteadOfBlocking() {
        Recorder(dir.resolve("small"), 10, Logger.getAnonymousLogger()).use { small ->
            small.startRun(RunId("r1"))
            repeat(200_000) { small.emit(event(it.toLong(), "damage")) }
            val summary = small.stopRun()
            assertTrue(small.dropped > 0)
            assertEquals(200_000L, summary.events + small.dropped)
            assertNotEquals(0L, summary.events)
        }
    }

    @Test
    fun aStartGivenUpOnOpensNoRunFile() {
        val writerBusy = CountDownLatch(1)
        val writerMayGoOn = CountDownLatch(1)
        // The writer formats this event's field while the start below waits for it.
        val slow =
            object {
                override fun toString(): String {
                    writerBusy.countDown()
                    writerMayGoOn.await()
                    return "slow"
                }
            }
        recorder.emit(Event(1, 1_000, "lamo", "damage", mapOf("slow" to slow)))
        writerBusy.await()
        val id = RunId("r1")
        Thread.currentThread().interrupt()
        assertThrows<IOException> { recorder.startRun(id) }
        assertTrue(Thread.interrupted())
        writerMayGoOn.countDown()
        recorder.startRun(RunId("r2"))
        recorder.emit(event(2, "damage"))
        assertEquals(1L, recorder.stopRun().events)
        assertFalse(Files.exists(recorder.runFile(id)), "no run file for the start that was given up on")
        recorder.startRun(id)
        recorder.stopRun()
    }

    @Test
    fun eventsReachTheFileWithoutAStopWithinAFewHundredMillis() {
        val id = RunId("r1")
        recorder.startRun(id)
        repeat(50) { tick ->
            recorder.emit(event(tick.toLong(), "tick"))
            Thread.sleep(20)
        }
        assertTrue(Files.readAllLines(recorder.runFile(id)).size >= 30)
        recorder.stopRun()
    }

    @Test
    fun aFullQueueStillTakesTheRunMarkersAndTheStopCountsWhatItDropped() {
        Recorder(dir.resolve("small"), 10, Logger.getAnonymousLogger()).use { small ->
            val id = RunId("r1")
            small.startRun(id)
            small.emit(event(0, "run_start"))
            val writerBusy = CountDownLatch(1)
            val writerMayGoOn = CountDownLatch(1)
            val slow =
                object {
                    override fun toString(): String {
                        writerBusy.countDown()
                        writerMayGoOn.await()
                        return "slow"
                    }
                }
            small.emit(Event(1, 1_000, "lamo", "damage", mapOf("slow" to slow)))
            writerBusy.await()
            repeat(20) { small.emit(event(2L + it, "damage")) }
            small.emit(event(30, "run_stop"))
            writerMayGoOn.countDown()
            val summary = small.stopRun()
            val types = Files.readAllLines(small.runFile(id)).map { Regex(""""type":"([a-z_]+)"""").find(it)?.groupValues?.get(1) }
            assertEquals("run_start", types.first())
            assertEquals("run_stop", types.last())
            assertEquals(10L, summary.dropped)
        }
    }
}
