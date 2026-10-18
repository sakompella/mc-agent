package dev.lamo

import java.util.concurrent.ArrayBlockingQueue

/**
 * The bounded queue of accepted inputs. Each accepted input gets a number, 1, 2, 3, ..., and the number is given and the input queued in
 * one step, so the queue's order is the numbers' order. The client tick drains the queue; [applied] says how far it has got: every input
 * numbered up to [Applied.seq] has been applied, and none after it; those of them in [Applied.refused] were refused, not applied.
 */
internal class InputLedger(capacity: Int) {
    /**
     * The number of the newest input the tick took (0 before any) and the tick's time in epoch milliseconds, and the numbers of the
     * newest [MAX_REFUSED] inputs the tick refused (those it took and did nothing with), oldest first. One value, so a reader sees both together.
     */
    data class Applied(val seq: Long, val atMs: Long, val refused: List<Long> = emptyList())

    private class Numbered(val seq: Long, val request: InputRequest)

    private val queue = ArrayBlockingQueue<Numbered>(capacity)
    private var accepted = 0L

    @Volatile var applied = Applied(0, 0)
        private set

    /** The input's number, or null when the queue is full; a refused input takes no number. */
    @Synchronized
    fun offer(request: InputRequest): Long? {
        val numbered = Numbered(accepted + 1, request)
        if (!queue.offer(numbered)) return null
        accepted = numbered.seq
        return numbered.seq
    }

    /**
     * Takes every queued input in order, on the client thread. An input is passed on after [apply] returns for it, which says whether it
     * applied the input: false means it refused it and did nothing, and the number is then reported in [Applied.refused].
     */
    fun drain(nowMs: Long, apply: (InputRequest) -> Boolean) {
        while (true) {
            val next = queue.poll() ?: return
            val refused = if (apply(next.request)) applied.refused else (applied.refused + next.seq).takeLast(MAX_REFUSED)
            applied = Applied(next.seq, nowMs, refused)
        }
    }

    companion object {
        const val MAX_REFUSED = 64
    }
}
