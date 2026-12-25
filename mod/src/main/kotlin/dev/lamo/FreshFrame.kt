package dev.lamo

/**
 * Waits up to [timeoutNanos] for a frame captured after client tick number [tick]: [newestTick] is the tick count the newest frame was captured at, null before
 * the first frame, and [want] asks for a frame to be drawn. Returns the nanoseconds waited, 0 when the newest frame was already fresh. Ticks are counted, not
 * timed, because a tick and a frame captured just before it can share a millisecond.
 */
internal fun awaitFrameAfterTick(tick: Long, newestTick: () -> Long?, want: () -> Unit, timeoutNanos: Long): Long {
    fun fresh() = newestTick()?.let { it >= tick } == true
    if (fresh()) return 0
    want()
    val start = System.nanoTime()
    while (!fresh() && System.nanoTime() - start < timeoutNanos) Thread.sleep(1)
    return System.nanoTime() - start
}

/**
 * Whether a frame captured at [capturedAtMs] is too old at [now] to say what the client shows. A client that runs draws at least once a second
 * ([RenderOnDemand]), so the newest frame is this old only when its thread is stuck, as `/health` says of a tick this old.
 */
internal fun isStaleFrame(capturedAtMs: Long, now: Long) = now - capturedAtMs > HealthAnswer.STALE_TICK_MS
