package dev.lamo

import kotlin.concurrent.thread
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class FrameStatsTest {
    private fun withIntervalsMs(vararg intervalsMs: Long): FrameStats {
        val stats = FrameStats()
        var now = 5_000L
        stats.record(now)
        for (ms in intervalsMs) {
            now += ms * MS
            stats.record(now)
        }
        return stats
    }

    private fun Map<String, Any>.double(key: String) = getValue(key) as Double

    @Test
    fun emptyAndSingleFrameReportZeros() {
        for (stats in listOf(FrameStats(), withIntervalsMs())) {
            val s = stats.snapshot()
            assertEquals(0L, s["frames"])
            assertEquals(0L, s["dropped_samples"])
            for (key in
                listOf("wall_seconds", "mean_fps", "frame_time_p50_ms", "frame_time_p95_ms", "frame_time_p99_ms", "frame_time_max_ms", "one_percent_low_fps")) {
                assertEquals(0.0, s.double(key), key)
            }
        }
    }

    @Test
    fun knownSequencePercentiles() {
        val s = withIntervalsMs(*LongArray(100) { it + 1L }).snapshot()
        assertEquals(100L, s["frames"])
        assertEquals(5.05, s.double("wall_seconds"), 1e-9)
        assertEquals(100 / 5.05, s.double("mean_fps"), 1e-9)
        assertEquals(50.0, s.double("frame_time_p50_ms"), 1e-9)
        assertEquals(95.0, s.double("frame_time_p95_ms"), 1e-9)
        assertEquals(99.0, s.double("frame_time_p99_ms"), 1e-9)
        assertEquals(100.0, s.double("frame_time_max_ms"), 1e-9)
        assertEquals(10.0, s.double("one_percent_low_fps"), 1e-9) // slowest 1 frame = 100 ms
    }

    @Test
    fun onePercentLowAveragesSlowestCeilN() {
        val ms = LongArray(150) { 10 }
        ms[3] = 100
        ms[77] = 50 // k = ceil(1.5) = 2 -> mean(100, 50) = 75 ms
        assertEquals(1000.0 / 75.0, withIntervalsMs(*ms).snapshot().double("one_percent_low_fps"), 1e-9)
    }

    @Test
    fun resetClearsEverythingIncludingBaseline() {
        val stats = withIntervalsMs(10, 20, 30)
        stats.reset()
        assertEquals(0L, stats.snapshot()["frames"])
        stats.record(1_000_000_000_000L) // baseline only, no huge interval
        stats.record(1_000_000_000_000L + 16 * MS)
        val s = stats.snapshot()
        assertEquals(1L, s["frames"])
        assertEquals(16.0, s.double("frame_time_max_ms"), 1e-9)
    }

    @Test
    fun backwardsTimeRejectedAndStateKept() {
        val stats = withIntervalsMs(10)
        assertThrows<IllegalArgumentException> { stats.record(0) }
        assertEquals(1L, stats.snapshot()["frames"])
    }

    @Test
    fun beyondCapKeepsExactTotalsAndMaxAndReportsDropped() {
        val stats = FrameStats()
        val extra = 3L
        val intervals = FrameStats.MAX_SAMPLES + extra
        stats.record(0)
        var now = 0L
        for (i in 1..intervals) {
            now += if (i == intervals) 500 * MS else MS // slow last frame must still show in max
            stats.record(now)
        }
        val s = stats.snapshot()
        assertEquals(intervals, s["frames"])
        assertEquals(extra, s["dropped_samples"])
        assertEquals(500.0, s.double("frame_time_max_ms"), 1e-9)
        assertEquals(now / 1e9, s.double("wall_seconds"), 1e-6)
        assertEquals(intervals / (now / 1e9), s.double("mean_fps"), 1e-6)
        assertEquals(1.0, s.double("frame_time_p50_ms"), 1e-9)
        stats.reset()
        assertEquals(0L, stats.snapshot()["dropped_samples"])
        assertEquals(0L, stats.droppedSamples())
    }

    @Test
    fun aSnapshotTakenWhileFramesAreRecordedIsConsistent() {
        val stats = FrameStats()
        val frames = 200_000L
        val recorder = thread {
            for (i in 0..frames) stats.record(i * MS)
        }
        val snapshots = generateSequence { stats.snapshot().takeIf { recorder.isAlive } }.toList() + stats.snapshot()
        recorder.join()
        for (s in snapshots) {
            val counted = s["frames"] as Long
            assertEquals(counted / 1000.0, s.double("wall_seconds"), 1e-9, "the totals are of one moment")
            assertEquals(if (counted == 0L) 0.0 else 1.0, s.double("frame_time_p50_ms"), 1e-9, "the sample is of the same moment")
            assertEquals(0L, s["dropped_samples"])
        }
        assertEquals(frames, snapshots.last()["frames"])
    }

    private companion object {
        const val MS = 1_000_000L
    }
}
