package dev.lamo

import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.LongAdder

/** Main-thread time spent capturing values for the hot paths (tick samples and block-crossing moves). */
internal class CaptureCost {
    private val calls = LongAdder()
    private val nanos = LongAdder()
    private val maxNanos = AtomicLong()

    fun start(): Long = System.nanoTime()

    fun stop(startedNanos: Long) {
        val elapsed = System.nanoTime() - startedNanos
        calls.increment()
        nanos.add(elapsed)
        maxNanos.accumulateAndGet(elapsed) { a, b -> maxOf(a, b) }
    }

    fun reset() {
        calls.reset()
        nanos.reset()
        maxNanos.set(0)
    }

    fun snapshot(): Map<String, Any?> {
        val n = calls.sum()
        return mapOf("calls" to n, "mean_us" to if (n == 0L) 0.0 else nanos.sum() / 1000.0 / n, "max_us" to maxNanos.get() / 1000.0)
    }
}
