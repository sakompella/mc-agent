package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicInteger
import java.util.logging.Logger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.io.TempDir

class RecorderPropertiesTest {
    @TempDir
    lateinit var dir: Path
    private val cases = AtomicInteger()

    /** A fresh data folder for each generated case. */
    private fun newDataDir(): Path = dir.resolve("case-${cases.incrementAndGet()}")

    private fun recorder(dataDir: Path, capacity: Int) = Recorder(dataDir, capacity, Logger.getAnonymousLogger())

    /** Events numbered by position, so a file's order can be read back from the tick. */
    private fun numbered(tc: TestCase): List<Event> = tc.draw(lists(event).maxSize(120)).mapIndexed { i, e -> e.copy(tick = i.toLong()) }

    private fun ticksIn(lines: List<String>) = lines.map { parseStrictly(it).asJsonObject.get("tick").asLong }

    @HegelTest(testCases = 50)
    fun aRunFileHoldsEveryEventInOrderAndIsCompleteWhenStopReturns(tc: TestCase) {
        val events = numbered(tc)
        recorder(newDataDir(), 1_000).use { recorder ->
            val id = RunId("r")
            recorder.startRun(id)
            events.forEach(recorder::emit)
            val summary = recorder.stopRun()
            val lines = Files.readAllLines(recorder.runFile(id))
            assertEquals(events.map(Json::line), lines)
            assertEquals(events.size.toLong(), summary.events)
            assertEquals(events.groupingBy { it.type }.eachCount().mapValues { it.value.toLong() }, summary.byType)
            assertEquals(Files.size(recorder.runFile(id)), summary.bytes)
        }
    }

    @HegelTest(testCases = 50)
    fun outsideARunOnlyDiscreteEventsReachTheIdleFileInOrder(tc: TestCase) {
        val events = numbered(tc)
        val dataDir = newDataDir()
        recorder(dataDir, 1_000).use { recorder -> events.forEach(recorder::emit) }
        val idleFile = dataDir.resolve("idle.jsonl")
        val expected = events.filter { it.type != Recorder.TICK_SAMPLE }.map(Json::line)
        assertEquals(expected, if (Files.exists(idleFile)) Files.readAllLines(idleFile) else emptyList())
    }

    @HegelTest(testCases = 30)
    fun aFullQueueLosesNothingSilentlyAndKeepsTheSurvivorsInOrder(tc: TestCase) {
        val capacity = tc.draw(integers().min(1).max(20))
        val events = numbered(tc)
        recorder(newDataDir(), capacity).use { recorder ->
            val id = RunId("r")
            recorder.startRun(id)
            events.forEach(recorder::emit)
            val summary = recorder.stopRun()
            val ticks = ticksIn(Files.readAllLines(recorder.runFile(id)))
            assertEquals(events.size.toLong(), summary.events + recorder.dropped)
            assertEquals(summary.events, ticks.size.toLong())
            assertTrue(ticks.zipWithNext().all { (a, b) -> a < b }, "survivors out of order: $ticks")
        }
    }
}
