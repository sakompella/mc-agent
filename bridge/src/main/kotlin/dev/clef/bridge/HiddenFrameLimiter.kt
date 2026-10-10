package dev.clef.bridge

import java.util.concurrent.locks.LockSupport

/** Hidden-mode sleep only. The macOS timer is allocated lazily on the render thread. */
object HiddenFrameLimiter {
    private var timer: MacFrameTimer? = null

    @JvmStatic
    @Synchronized
    fun sleep(nanos: Long) {
        if (nanos <= 0) return
        check(HiddenMode.enabled()) { "Hidden frame limiter requires hidden mode" }
        val start = System.nanoTime()
        if (IS_MAC) {
            (timer ?: MacFrameTimer().also { timer = it }).sleep(nanos)
        } else {
            LockSupport.parkNanos(nanos)
        }
        LimiterStats.record(nanos, System.nanoTime() - start)
    }

    @Synchronized
    internal fun close() {
        timer?.close()
        timer = null
    }
}
