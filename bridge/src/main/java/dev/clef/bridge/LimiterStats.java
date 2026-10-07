package dev.clef.bridge;

import java.util.LinkedHashMap;
import java.util.Map;

/** Requested and measured limiter sleeps. Reset together with the frame statistics. */
public final class LimiterStats {
    private static final FrameStats REQUESTED = new FrameStats();
    private static final FrameStats ACTUAL = new FrameStats();
    private static long requestedTotal;
    private static long actualTotal;
    static { reset(); }

    private LimiterStats() {}

    public static synchronized void record(long requested, long actual) {
        requestedTotal += requested;
        actualTotal += actual;
        REQUESTED.record(requestedTotal);
        ACTUAL.record(actualTotal);
    }

    public static synchronized void reset() {
        requestedTotal = actualTotal = 0;
        REQUESTED.reset();
        ACTUAL.reset();
        REQUESTED.record(0);
        ACTUAL.record(0);
    }

    public static synchronized Map<String, Object> snapshot() {
        Map<String, Object> out = new LinkedHashMap<>();
        var requested = REQUESTED.snapshot();
        var actual = ACTUAL.snapshot();
        long count = (long) actual.get("frames");
        out.put("limiter_sleep_calls", count);
        out.put("limiter_requested_mean_ms", count == 0 ? 0.0 : requestedTotal / 1e6 / count);
        out.put("limiter_actual_mean_ms", count == 0 ? 0.0 : actualTotal / 1e6 / count);
        for (String percentile : new String[]{"p50", "p95", "max"}) {
            out.put("limiter_requested_" + percentile + "_ms", requested.get("frame_time_" + percentile + "_ms"));
            out.put("limiter_actual_" + percentile + "_ms", actual.get("frame_time_" + percentile + "_ms"));
        }
        return out;
    }
}
