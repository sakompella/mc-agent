package dev.clef.bridge

/**
 * Keys the bridge holds down, each with an optional deadline. Pure bookkeeping, time is passed in.
 * [expire] returns the keys to release: those past their deadline, and all of them when no input
 * request arrived within [WATCHDOG_MS].
 */
internal class HoldExpiry<K>(nowMs: Long) {
    private val deadlineByKey = HashMap<K, Long>()
    private var lastInputMs = nowMs

    val held: Set<K> get() = deadlineByKey.keys

    fun noteInput(nowMs: Long) {
        lastInputMs = nowMs
    }

    /** Holds the key, or moves its deadline if it is already held. Returns true if it was not held. */
    fun hold(key: K, nowMs: Long, holdMs: Long): Boolean {
        val deadline = if (holdMs > 0) nowMs + holdMs else NO_DEADLINE
        return deadlineByKey.put(key, deadline) == null
    }

    fun release(key: K) {
        deadlineByKey.remove(key)
    }

    fun releaseAll() {
        deadlineByKey.clear()
    }

    fun expire(nowMs: Long): List<K> {
        val stalled = nowMs - lastInputMs > WATCHDOG_MS
        val expired = deadlineByKey.filterValues { stalled || nowMs >= it }.keys.toList()
        deadlineByKey.keys.removeAll(expired.toSet())
        return expired
    }

    companion object {
        const val WATCHDOG_MS = 3000L
        private const val NO_DEADLINE = Long.MAX_VALUE
    }
}
