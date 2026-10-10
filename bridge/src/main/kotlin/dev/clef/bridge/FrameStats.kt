package dev.clef.bridge

import java.util.SplittableRandom
import kotlin.math.ceil

/**
 * Frame timing statistics. Thread safe.
 *
 * Frame count, total elapsed time and max interval always cover every interval since [reset].
 * Percentiles and one_percent_low_fps are exact while at most [MAX_SAMPLES] intervals exist (8 MB of
 * longs). Beyond that, a uniform reservoir sample (fixed seed, so deterministic) of MAX_SAMPLES
 * intervals feeds those figures, so they are estimates, and rare slow frames may be under-represented
 * in one_percent_low_fps. The snapshot key dropped_samples is the number of intervals not held in the
 * reservoir (0 when exact).
 *
 * The first [record] after a reset only sets the baseline. Each later call adds one interval, so
 * `frames` is the number of intervals.
 */
class FrameStats {
    private var intervals = LongArray(INITIAL_CAPACITY)
    private var stored = 0
    private var count = 0L
    private var maxNanos = 0L
    private var random = SplittableRandom(RESERVOIR_SEED)
    private var totalNanos = 0L
    private var lastNanos = 0L
    private var hasBaseline = false

    @Synchronized
    fun reset() {
        intervals = LongArray(INITIAL_CAPACITY)
        stored = 0
        count = 0
        maxNanos = 0
        random = SplittableRandom(RESERVOIR_SEED)
        totalNanos = 0
        lastNanos = 0
        hasBaseline = false
    }

    /** Records a frame at [nowNanos] (a monotonic clock). Throws if time goes backwards. */
    @Synchronized
    fun record(nowNanos: Long) {
        if (!hasBaseline) {
            hasBaseline = true
            lastNanos = nowNanos
            return
        }
        val interval = nowNanos - lastNanos
        require(interval >= 0) { "nowNanos went backwards: $nowNanos < $lastNanos" }
        lastNanos = nowNanos
        count++
        totalNanos += interval
        maxNanos = maxOf(maxNanos, interval)
        if (stored < MAX_SAMPLES) {
            if (stored == intervals.size) intervals = intervals.copyOf(minOf(MAX_SAMPLES, intervals.size * 2))
            intervals[stored++] = interval
        } else {
            val slot = random.nextLong(count)
            if (slot < MAX_SAMPLES) intervals[slot.toInt()] = interval
        }
    }

    /** Number of intervals not held in the percentile sample. */
    @Synchronized
    fun droppedSamples(): Long = count - stored

    /**
     * Keys: frames (Long); wall_seconds, mean_fps, frame_time_p50_ms, frame_time_p95_ms,
     * frame_time_p99_ms, frame_time_max_ms, one_percent_low_fps (Double); dropped_samples (Long).
     * frames, wall_seconds, mean_fps and frame_time_max_ms cover all intervals; see the class doc for
     * the rest. Percentiles use nearest rank. one_percent_low_fps is 1000 / mean of the slowest
     * ceil(n * 0.01) frame times in ms. All values are 0 when no interval exists or total time is 0.
     */
    @Synchronized
    fun snapshot(): Map<String, Any> {
        val sorted = intervals.copyOf(stored).apply { sort() }
        val wallSeconds = totalNanos / NANOS_PER_SECOND
        return linkedMapOf(
            "frames" to count,
            "wall_seconds" to wallSeconds,
            "mean_fps" to if (totalNanos > 0) count / wallSeconds else 0.0,
            "frame_time_p50_ms" to percentileMs(sorted, 0.50),
            "frame_time_p95_ms" to percentileMs(sorted, 0.95),
            "frame_time_p99_ms" to percentileMs(sorted, 0.99),
            "frame_time_max_ms" to maxNanos / NANOS_PER_MS,
            "one_percent_low_fps" to onePercentLowFps(sorted),
            "dropped_samples" to count - stored,
        )
    }

    companion object {
        const val MAX_SAMPLES = 1_000_000
        private const val INITIAL_CAPACITY = 1024
        private const val RESERVOIR_SEED = 0x5EEDL
        private const val NANOS_PER_MS = 1_000_000.0
        private const val NANOS_PER_SECOND = 1_000_000_000.0

        private fun percentileMs(sorted: LongArray, p: Double): Double {
            if (sorted.isEmpty()) return 0.0
            val rank = ceil(p * sorted.size).toInt()
            return sorted[maxOf(1, rank) - 1] / NANOS_PER_MS
        }

        private fun onePercentLowFps(sorted: LongArray): Double {
            if (sorted.isEmpty()) return 0.0
            val k = ceil(sorted.size * 0.01).toInt()
            val sum = sorted.takeLast(k).sum()
            return if (sum > 0) 1000.0 / ((sum / NANOS_PER_MS) / k) else 0.0
        }
    }
}
