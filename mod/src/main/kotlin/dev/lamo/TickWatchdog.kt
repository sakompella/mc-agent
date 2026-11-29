package dev.lamo

import java.lang.management.ManagementFactory

/**
 * Notices a client thread that has stopped ticking. [check] runs about once a second with the time of the latest client tick: once that tick is [stallMs] old
 * it reports the stall, once, and when ticks come again it reports how long they stopped. A check that comes more than [pauseMs] after the one before means the
 * whole process was stopped (a machine asleep, SIGSTOP), not the client thread alone, so the tick's age counts from that check instead.
 */
internal class StallWatch(private val stallMs: Long, private val pauseMs: Long) {
    sealed interface Event {
        data class Stalled(val ageMs: Long) : Event

        data class Resumed(val stalledMs: Long) : Event
    }

    private var lastCheck: Long? = null
    private var resumedAt = Long.MIN_VALUE

    /** The tick a reported stall stopped at. */
    private var stalledAt: Long? = null

    fun check(lastTickAt: Long?, now: Long): Event? {
        val previous = lastCheck
        lastCheck = now
        if (previous != null && now - previous > pauseMs) resumedAt = now
        val stalled = stalledAt
        return when {
            lastTickAt == null || lastTickAt == stalled -> null
            stalled != null -> {
                stalledAt = null
                Event.Resumed(lastTickAt - stalled)
            }
            now - maxOf(lastTickAt, resumedAt) < stallMs -> null
            else -> {
                stalledAt = lastTickAt
                Event.Stalled(now - maxOf(lastTickAt, resumedAt))
            }
        }
    }
}

/** A daemon thread that writes every thread's stack to the client log when the client thread stalls (#256), so a wedged client can be diagnosed. */
internal object TickWatchdog {
    private const val STALL_MS = 10_000L
    private const val PERIOD_MS = 1_000L
    private const val PAUSE_MS = 5_000L

    fun start(lastTickAt: () -> Long?) {
        Thread({ watch(lastTickAt) }, "lamo-watchdog").apply { isDaemon = true }.start()
    }

    private fun watch(lastTickAt: () -> Long?) {
        val watch = StallWatch(STALL_MS, PAUSE_MS)
        while (true) {
            Thread.sleep(PERIOD_MS)
            when (val event = watch.check(lastTickAt(), System.currentTimeMillis())) {
                is StallWatch.Event.Stalled -> Lamo.LOG.error("The client thread has not ticked for {} ms. Every thread:\n{}", event.ageMs, threadDump())
                is StallWatch.Event.Resumed -> Lamo.LOG.warn("The client thread ticks again after a {} ms stall", event.stalledMs)
                null -> Unit
            }
        }
    }

    /** Each thread's name, state, the lock it waits on and who holds it, and its whole stack; then the deadlocked threads, if any. */
    private fun threadDump(): String = buildString {
        val threads = ManagementFactory.getThreadMXBean()
        for (info in threads.dumpAllThreads(false, false)) {
            append('"').append(info.threadName).append("\" ").append(info.threadState)
            info.lockName?.let { append(" on ").append(it) }
            info.lockOwnerName?.let { append(" held by \"").append(it).append('"') }
            append('\n')
            for (frame in info.stackTrace) append("\tat ").append(frame).append('\n')
        }
        threads.findDeadlockedThreads()?.let { ids -> append("Deadlocked: ").append(threads.getThreadInfo(ids).joinToString { it.threadName }) }
    }
}
