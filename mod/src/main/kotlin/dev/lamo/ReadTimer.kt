package dev.lamo

import java.util.Locale

/**
 * Logs the mean, 95th percentile and worst time of a kind of read every [EVERY] reads, so the cost of a read is visible in the client log. Render thread only.
 */
internal class ReadTimer(private val name: String) {
    private val nanos = LongArray(EVERY)
    private var timed = 0

    /** Runs [compute] and times it when it gives a read. */
    fun <T> time(compute: () -> T?): T? {
        val started = System.nanoTime()
        val read = compute() ?: return null
        nanos[timed] = System.nanoTime() - started
        timed += 1
        if (timed == EVERY) {
            val sorted = nanos.sorted()
            Lamo.LOG.info(
                "{}: {} computations, mean {} ms, p95 {} ms, max {} ms",
                name,
                timed,
                "%.2f".format(Locale.ROOT, sorted.average() / NANOS_PER_MS),
                "%.2f".format(Locale.ROOT, sorted[EVERY * P95_PERCENT / 100 - 1] / NANOS_PER_MS),
                "%.2f".format(Locale.ROOT, sorted.last() / NANOS_PER_MS),
            )
            timed = 0
        }
        return read
    }

    private companion object {
        const val EVERY = 200
        const val P95_PERCENT = 95
    }
}
