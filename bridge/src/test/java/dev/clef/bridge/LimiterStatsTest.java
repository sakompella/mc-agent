package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.*;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

class LimiterStatsTest {
    @BeforeEach void reset() { LimiterStats.reset(); }

    @Test void measuresRequestedAndActualSeparately() {
        LimiterStats.record(5_000_000, 25_000_000);
        LimiterStats.record(10_000_000, 30_000_000);
        var stats = LimiterStats.snapshot();
        assertEquals(2L, stats.get("limiter_sleep_calls"));
        assertEquals(7.5, stats.get("limiter_requested_mean_ms"));
        assertEquals(27.5, stats.get("limiter_actual_mean_ms"));
        assertEquals(5.0, stats.get("limiter_requested_p50_ms"));
        assertEquals(25.0, stats.get("limiter_actual_p50_ms"));
        assertEquals(30.0, stats.get("limiter_actual_p95_ms"));
    }

    @Test void resetClearsBothBaselines() {
        LimiterStats.record(10_000_000, 80_000_000);
        LimiterStats.reset();
        assertEquals(0L, LimiterStats.snapshot().get("limiter_sleep_calls"));
        assertEquals(0.0, LimiterStats.snapshot().get("limiter_actual_mean_ms"));
        LimiterStats.record(5_000_000, 5_100_000);
        var stats = LimiterStats.snapshot();
        assertEquals(1L, stats.get("limiter_sleep_calls"));
        assertEquals(5.1, stats.get("limiter_actual_p50_ms"));
    }
}
