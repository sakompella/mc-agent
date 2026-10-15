package dev.lamo

import java.nio.file.Files
import java.nio.file.Path
import java.util.logging.Logger
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class RecorderTest {
    @TempDir
    lateinit var dir: Path
    private lateinit var recorder: Recorder

    @BeforeEach
    fun open() {
        recorder = Recorder(dir, 1_000, Logger.getAnonymousLogger())
    }

    @AfterEach
    fun shut() = recorder.close()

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
    fun outsideARunTickSamplesAreDroppedAndDiscreteEventsGoToTheIdleFile() {
        recorder.emit(event(1, "tick"))
        recorder.emit(event(2, "join"))
        recorder.startRun(RunId("r1"))
        recorder.stopRun()
        recorder.close()
        val idle = Files.readAllLines(dir.resolve("idle.jsonl"))
        assertEquals(1, idle.size)
        assertTrue(idle.single().contains(""""type":"join""""))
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
    fun eventsReachTheFileWithoutAStopWithinAFewHundredMillis() {
        val id = RunId("r1")
        recorder.startRun(id)
        repeat(50) {
            recorder.emit(event(it.toLong(), "tick"))
            Thread.sleep(20)
        }
        assertTrue(Files.readAllLines(recorder.runFile(id)).size >= 30)
        recorder.stopRun()
    }
}
