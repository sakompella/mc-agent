package dev.lamo

import java.lang.management.ManagementFactory
import org.slf4j.Logger

/**
 * Notices a client thread that has stopped ticking. [check] runs about once a second with the time of the latest client tick: once that tick is [stallMs] old
 * it reports the stall, once; once it is [hungMs] old it reports that, once; and when ticks come again it reports how long they stopped. A check that comes
 * more than [pauseMs] after the one before means the whole process was stopped (a machine asleep, SIGSTOP), not the client thread alone, so the tick's age
 * counts from that check instead. A client that has not ticked at all [startMs] after the first check is hung too.
 */
internal class StallWatch(private val stallMs: Long, private val hungMs: Long, private val pauseMs: Long, private val startMs: Long) {
    sealed interface Event {
        data class Stalled(val ageMs: Long) : Event

        data class Hung(val ageMs: Long) : Event

        data class NeverTicked(val ageMs: Long) : Event

        data class Resumed(val stalledMs: Long) : Event
    }

    private var firstCheck: Long? = null
    private var lastCheck: Long? = null
    private var resumedAt = Long.MIN_VALUE

    /** The tick a reported stall stopped at. */
    private var stalledAt: Long? = null
    private var hungReported = false

    fun check(lastTickAt: Long?, now: Long): Event? {
        val previous = lastCheck
        lastCheck = now
        if (previous != null && now - previous > pauseMs) resumedAt = now
        val stalled = stalledAt
        if (lastTickAt == null) return neverTicked(now)
        val age = now - maxOf(lastTickAt, resumedAt)
        return when {
            lastTickAt == stalled && age >= hungMs && !hungReported -> {
                hungReported = true
                Event.Hung(age)
            }
            lastTickAt == stalled -> null
            stalled != null -> {
                stalledAt = null
                hungReported = false
                Event.Resumed(lastTickAt - stalled)
            }
            age < stallMs -> null
            else -> {
                stalledAt = lastTickAt
                Event.Stalled(age)
            }
        }
    }

    private fun neverTicked(now: Long): Event? {
        val age = now - maxOf(firstCheck ?: now.also { firstCheck = it }, resumedAt)
        if (age < startMs || hungReported) return null
        hungReported = true
        return Event.NeverTicked(age)
    }
}

/**
 * Writes every thread's stack to [log] when the client thread stalls (#256), so a wedged client can be diagnosed, and calls [halt] when the stall lasts, so the
 * service manager restarts the client (#262). [check] runs about once a second.
 */
internal class TickWatchdog(
    private val lastTickAt: () -> Long?,
    private val now: () -> Long,
    private val threadDump: () -> String,
    private val halt: (Int) -> Unit,
    private val log: Logger,
) {
    private val watch = StallWatch(STALL_MS, HUNG_MS, PAUSE_MS, START_MS)

    fun check() {
        when (val event = watch.check(lastTickAt(), now())) {
            is StallWatch.Event.Stalled -> log.error("The client thread has not ticked for {} ms. Every thread:\n{}", event.ageMs, threadDump())
            is StallWatch.Event.Hung -> {
                log.error("The client thread has not ticked for {} ms. Halting the JVM so that its supervisor restarts the client.", event.ageMs)
                halt(HUNG_EXIT_CODE)
            }
            is StallWatch.Event.NeverTicked -> {
                log.error("The client has not ticked {} ms after its start. Halting the JVM. Every thread:\n{}", event.ageMs, threadDump())
                halt(HUNG_EXIT_CODE)
            }
            is StallWatch.Event.Resumed -> log.warn("The client thread ticks again after a {} ms stall", event.stalledMs)
            null -> Unit
        }
    }

    companion object {
        const val STALL_MS = 10_000L

        /** Far past a garbage collection or a world load, which block the client thread for seconds. */
        const val HUNG_MS = 60_000L
        const val PAUSE_MS = 5_000L

        /** Far past a slow start, whose resource loading comes before the first tick. */
        const val START_MS = 300_000L
        const val HUNG_EXIT_CODE = 70
        private const val PERIOD_MS = 1_000L

        /**
         * A daemon thread that runs [check] every second and halts the JVM with `Runtime.halt`, which skips shutdown hooks, which a wedged JVM may never
         * finish.
         */
        fun start(lastTickAt: () -> Long?) {
            val watchdog = TickWatchdog(lastTickAt, System::currentTimeMillis, ::threadDump, Runtime.getRuntime()::halt, Lamo.LOG)
            val thread =
                Thread(
                    {
                        while (true) {
                            Thread.sleep(PERIOD_MS)
                            watchdog.check()
                        }
                    },
                    "lamo-watchdog",
                )
            thread.isDaemon = true
            thread.start()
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
}
