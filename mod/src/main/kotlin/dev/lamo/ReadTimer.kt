package dev.lamo

/** Logs the mean and the worst time of a kind of read every [EVERY] reads, so the cost of a read is visible in the client log. Render thread only. */
internal class ReadTimer(private val name: String) {
    private var timed = 0
    private var totalNanos = 0L
    private var maxNanos = 0L

    /** Runs [compute] and times it when it gives a read. */
    fun <T> time(compute: () -> T?): T? {
        val started = System.nanoTime()
        val read = compute() ?: return null
        val took = System.nanoTime() - started
        timed += 1
        totalNanos += took
        maxNanos = maxOf(maxNanos, took)
        if (timed == EVERY) {
            Lamo.LOG.info("{}: {} computations, mean {} ms, max {} ms", name, timed, "%.2f".format(totalNanos / 1e6 / timed), "%.2f".format(maxNanos / 1e6))
            timed = 0
            totalNanos = 0
            maxNanos = 0
        }
        return read
    }

    private companion object {
        const val EVERY = 200
    }
}
