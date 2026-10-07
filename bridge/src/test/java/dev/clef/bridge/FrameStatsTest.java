package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.*;

import java.util.Map;
import org.junit.jupiter.api.Test;

class FrameStatsTest {
    private static final long MS = 1_000_000L;

    private static FrameStats withIntervalsMs(long... intervalsMs) {
        FrameStats stats = new FrameStats();
        long now = 5_000;
        stats.record(now);
        for (long ms : intervalsMs) {
            now += ms * MS;
            stats.record(now);
        }
        return stats;
    }

    @Test
    void emptyAndSingleFrameReportZeros() {
        for (FrameStats stats : new FrameStats[] {new FrameStats(), withIntervalsMs()}) {
            Map<String, Object> s = stats.snapshot();
            assertEquals(0L, s.get("frames"));
            assertEquals(0L, s.get("dropped_samples"));
            for (String key : new String[] {"wall_seconds", "mean_fps", "frame_time_p50_ms", "frame_time_p95_ms",
                    "frame_time_p99_ms", "frame_time_max_ms", "one_percent_low_fps"}) {
                assertEquals(0.0, (Double) s.get(key), key);
            }
        }
    }

    @Test
    void knownSequencePercentiles() {
        long[] ms = new long[100];
        for (int i = 0; i < 100; i++) {
            ms[i] = i + 1; // 1..100 ms, in order
        }
        Map<String, Object> s = withIntervalsMs(ms).snapshot();
        assertEquals(100L, s.get("frames"));
        assertEquals(5.05, (Double) s.get("wall_seconds"), 1e-9);
        assertEquals(100 / 5.05, (Double) s.get("mean_fps"), 1e-9);
        assertEquals(50.0, (Double) s.get("frame_time_p50_ms"), 1e-9);
        assertEquals(95.0, (Double) s.get("frame_time_p95_ms"), 1e-9);
        assertEquals(99.0, (Double) s.get("frame_time_p99_ms"), 1e-9);
        assertEquals(100.0, (Double) s.get("frame_time_max_ms"), 1e-9);
        assertEquals(10.0, (Double) s.get("one_percent_low_fps"), 1e-9); // slowest 1 frame = 100 ms
    }

    @Test
    void onePercentLowAveragesSlowestCeilN() {
        long[] ms = new long[150];
        java.util.Arrays.fill(ms, 10);
        ms[3] = 100;
        ms[77] = 50; // k = ceil(1.5) = 2 -> mean(100, 50) = 75 ms
        Map<String, Object> s = withIntervalsMs(ms).snapshot();
        assertEquals(1000.0 / 75.0, (Double) s.get("one_percent_low_fps"), 1e-9);
    }

    @Test
    void resetClearsEverythingIncludingBaseline() {
        FrameStats stats = withIntervalsMs(10, 20, 30);
        stats.reset();
        assertEquals(0L, stats.snapshot().get("frames"));
        stats.record(1_000_000_000_000L); // baseline only, no huge interval
        stats.record(1_000_000_000_000L + 16 * MS);
        Map<String, Object> s = stats.snapshot();
        assertEquals(1L, s.get("frames"));
        assertEquals(16.0, (Double) s.get("frame_time_max_ms"), 1e-9);
    }

    @Test
    void backwardsTimeRejectedAndStateKept() {
        FrameStats stats = withIntervalsMs(10);
        assertThrows(IllegalArgumentException.class, () -> stats.record(0));
        assertEquals(1L, stats.snapshot().get("frames"));
    }

    @Test
    void beyondCapKeepsExactTotalsAndMaxAndReportsDropped() {
        FrameStats stats = new FrameStats();
        long extra = 3;
        long intervals = FrameStats.MAX_SAMPLES + extra;
        stats.record(0);
        long now = 0;
        for (long i = 1; i <= intervals; i++) {
            long step = i == intervals ? 500 * MS : MS; // slow last frame must still show in max
            now += step;
            stats.record(now);
        }
        Map<String, Object> s = stats.snapshot();
        assertEquals(intervals, s.get("frames"));
        assertEquals(extra, s.get("dropped_samples"));
        assertEquals(500.0, (Double) s.get("frame_time_max_ms"), 1e-9);
        assertEquals(now / 1e9, (Double) s.get("wall_seconds"), 1e-6);
        assertEquals(intervals / (now / 1e9), (Double) s.get("mean_fps"), 1e-6);
        assertEquals(1.0, (Double) s.get("frame_time_p50_ms"), 1e-9);
        stats.reset();
        assertEquals(0L, stats.snapshot().get("dropped_samples"));
        assertEquals(0L, stats.droppedSamples());
    }
}
