package dev.lamo

/** Requested and measured limiter sleeps. Reset together with the frame statistics. */
object LimiterStats {
    private val requested = FrameStats()
    private val actual = FrameStats()
    private var requestedTotal = 0L
    private var actualTotal = 0L

    init {
        reset()
    }

    @Synchronized
    fun record(requestedNanos: Long, actualNanos: Long) {
        requestedTotal += requestedNanos
        actualTotal += actualNanos
        requested.record(requestedTotal)
        actual.record(actualTotal)
    }

    @Synchronized
    fun reset() {
        requestedTotal = 0
        actualTotal = 0
        requested.reset()
        actual.reset()
        requested.record(0)
        actual.record(0)
    }

    @Synchronized
    fun snapshot(): Map<String, Any> {
        val requestedStats = requested.snapshot()
        val actualStats = actual.snapshot()
        val count = actualStats.getValue("frames") as Long
        val out =
            linkedMapOf<String, Any>(
                "limiter_sleep_calls" to count,
                "limiter_requested_mean_ms" to if (count == 0L) 0.0 else requestedTotal / NANOS_PER_MS / count,
                "limiter_actual_mean_ms" to if (count == 0L) 0.0 else actualTotal / NANOS_PER_MS / count,
            )
        for (percentile in listOf("p50", "p95", "max")) {
            out["limiter_requested_${percentile}_ms"] = requestedStats.getValue("frame_time_${percentile}_ms")
            out["limiter_actual_${percentile}_ms"] = actualStats.getValue("frame_time_${percentile}_ms")
        }
        return out
    }
}
