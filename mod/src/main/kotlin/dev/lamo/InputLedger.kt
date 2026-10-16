package dev.lamo

import java.util.concurrent.ArrayBlockingQueue

/**
 * The bounded queue of accepted inputs. Each accepted input gets a number, 1, 2, 3, ..., and the number is given and the input queued in
 * one step, so the queue's order is the numbers' order. The client tick drains the queue; [applied] says how far it has got: every input
 * numbered up to [Applied.seq] has been applied, and none after it.
 */
internal class InputLedger(capacity: Int) {
    /** The number of the newest input the tick applied (0 before any) and the tick's time in epoch milliseconds. */
    data class Applied(val seq: Long, val atMs: Long)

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

    /** Applies every queued input in order, on the client thread. An input counts as applied after [apply] returns for it. */
    fun drain(nowMs: Long, apply: (InputRequest) -> Unit) {
        while (true) {
            val next = queue.poll() ?: return
            apply(next.request)
            applied = Applied(next.seq, nowMs)
        }
    }
}
