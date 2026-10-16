package dev.lamo.feed

import com.google.gson.Gson
import java.util.concurrent.atomic.AtomicLong

/** The feed's cost, reported only on its own port. Tick times are the client-thread time of one [FeedRuntime.tick] while a viewer is connected. */
internal class FeedStats {
    private val recent = LongArray(WINDOW_TICKS)
    private var ticks = 0L
    private var totalNanos = 0L
    private var maxNanos = 0L
    private var snapshotSections = 0
    private var snapshotMillis = 0.0

    val messagesSent = AtomicLong()
    val sectionsSent = AtomicLong()
    val bytesSent = AtomicLong()
    val clientsAccepted = AtomicLong()
    val clientsDropped = AtomicLong()

    /** A new viewer connected: its numbers start from zero. */
    @Synchronized
    fun startClient() {
        ticks = 0
        totalNanos = 0
        maxNanos = 0
        snapshotSections = 0
        snapshotMillis = 0.0
        messagesSent.set(0)
        sectionsSent.set(0)
        bytesSent.set(0)
        clientsAccepted.incrementAndGet()
    }

    @Synchronized
    fun recordTick(nanos: Long) {
        recent[(ticks % WINDOW_TICKS).toInt()] = nanos
        ticks++
        totalNanos += nanos
        maxNanos = maxOf(maxNanos, nanos)
    }

    @Synchronized
    fun recordSnapshot(result: SnapshotResult) {
        snapshotSections = result.sections
        snapshotMillis = result.millis
    }

    @Synchronized
    fun json(connected: Boolean, queueDepth: Int): String {
        val window = recent.copyOf(minOf(ticks, WINDOW_TICKS.toLong()).toInt()).also { it.sort() }
        val p99 = if (window.isEmpty()) 0L else window[(window.size * 99 + 99) / 100 - 1]
        return Gson().toJson(
            linkedMapOf(
                "connected" to connected,
                "queue_depth" to queueDepth,
                "ticks" to ticks,
                "tick_mean_ms" to if (ticks == 0L) 0.0 else totalNanos / 1e6 / ticks,
                "tick_p99_ms" to p99 / 1e6,
                "tick_max_ms" to maxNanos / 1e6,
                "snapshot_sections" to snapshotSections,
                "snapshot_ms" to snapshotMillis,
                "messages_sent" to messagesSent.get(),
                "sections_sent" to sectionsSent.get(),
                "bytes_sent" to bytesSent.get(),
                "clients_accepted" to clientsAccepted.get(),
                "clients_dropped" to clientsDropped.get(),
            ),
        )
    }

    private companion object {
        /** Ticks the p99 is taken over: one minute at 20 ticks a second. */
        const val WINDOW_TICKS = 1200
    }
}
