package dev.clef.bridge;

import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.SplittableRandom;

/**
 * Frame timing statistics. Thread safe.
 *
 * <p>Frame count, total elapsed time and max interval always cover every interval since
 * {@link #reset()}. Percentiles and one_percent_low_fps are exact while at most
 * {@link #MAX_SAMPLES} intervals exist (8 MB of longs). Beyond that, a uniform reservoir sample
 * (fixed seed, so deterministic) of MAX_SAMPLES intervals feeds those figures, so they are
 * estimates, and rare slow frames may be under-represented in one_percent_low_fps. The snapshot
 * key dropped_samples is the number of intervals not held in the reservoir (0 when exact).
 *
 * <p>The first {@link #record(long)} after a reset only sets the baseline. Each later call adds one
 * interval, so {@code frames} is the number of intervals.
 */
public final class FrameStats {
    public static final int MAX_SAMPLES = 1_000_000;
    private static final long RESERVOIR_SEED = 0x5EEDL;
    private static final double NANOS_PER_MS = 1_000_000.0;
    private static final double NANOS_PER_SECOND = 1_000_000_000.0;

    private long[] intervals = new long[1024];
    private int stored;
    private long count;
    private long maxNanos;
    private SplittableRandom random = new SplittableRandom(RESERVOIR_SEED);
    private long totalNanos;
    private long lastNanos;
    private boolean hasBaseline;

    public synchronized void reset() {
        intervals = new long[1024];
        stored = 0;
        count = 0;
        maxNanos = 0;
        random = new SplittableRandom(RESERVOIR_SEED);
        totalNanos = 0;
        lastNanos = 0;
        hasBaseline = false;
    }

    /** Records a frame at {@code nowNanos} (a monotonic clock). Throws if time goes backwards. */
    public synchronized void record(long nowNanos) {
        if (!hasBaseline) {
            hasBaseline = true;
            lastNanos = nowNanos;
            return;
        }
        long interval = nowNanos - lastNanos;
        if (interval < 0) {
            throw new IllegalArgumentException("nowNanos went backwards: " + nowNanos + " < " + lastNanos);
        }
        lastNanos = nowNanos;
        count++;
        totalNanos += interval;
        maxNanos = Math.max(maxNanos, interval);
        if (stored < MAX_SAMPLES) {
            if (stored == intervals.length) {
                intervals = Arrays.copyOf(intervals, Math.min(MAX_SAMPLES, intervals.length * 2));
            }
            intervals[stored++] = interval;
        } else {
            long slot = random.nextLong(count);
            if (slot < MAX_SAMPLES) {
                intervals[(int) slot] = interval;
            }
        }
    }

    /** Number of intervals not held in the percentile sample. */
    public synchronized long droppedSamples() {
        return count - stored;
    }

    /**
     * Keys: frames (Long); wall_seconds, mean_fps, frame_time_p50_ms, frame_time_p95_ms,
     * frame_time_p99_ms, frame_time_max_ms, one_percent_low_fps (Double); dropped_samples (Long).
     * frames, wall_seconds, mean_fps and frame_time_max_ms cover all intervals; see class doc for the rest. Percentiles use nearest
     * rank. one_percent_low_fps is 1000 / mean of the slowest ceil(n * 0.01) frame times in ms.
     * All values are 0 when no interval exists or total time is 0.
     */
    public synchronized Map<String, Object> snapshot() {
        long[] sorted = Arrays.copyOf(intervals, stored);
        Arrays.sort(sorted);
        double wallSeconds = totalNanos / NANOS_PER_SECOND;
        double meanFps = totalNanos > 0 ? count / wallSeconds : 0.0;

        Map<String, Object> out = new LinkedHashMap<>();
        out.put("frames", count);
        out.put("wall_seconds", wallSeconds);
        out.put("mean_fps", meanFps);
        out.put("frame_time_p50_ms", percentileMs(sorted, 0.50));
        out.put("frame_time_p95_ms", percentileMs(sorted, 0.95));
        out.put("frame_time_p99_ms", percentileMs(sorted, 0.99));
        out.put("frame_time_max_ms", maxNanos / NANOS_PER_MS);
        out.put("one_percent_low_fps", onePercentLowFps(sorted));
        out.put("dropped_samples", count - stored);
        return out;
    }

    private static double percentileMs(long[] sorted, double p) {
        if (sorted.length == 0) {
            return 0.0;
        }
        int rank = (int) Math.ceil(p * sorted.length);
        return sorted[Math.max(1, rank) - 1] / NANOS_PER_MS;
    }

    private static double onePercentLowFps(long[] sorted) {
        int n = sorted.length;
        if (n == 0) {
            return 0.0;
        }
        int k = (int) Math.ceil(n * 0.01);
        long sum = 0;
        for (int i = n - k; i < n; i++) {
            sum += sorted[i];
        }
        return sum > 0 ? 1000.0 / ((sum / NANOS_PER_MS) / k) : 0.0;
    }
}
