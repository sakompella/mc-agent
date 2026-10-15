package dev.lamo

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class InputLedgerTest {
    private fun request(n: Long) = InputRequest(holdMs = n)

    @Test
    fun `an input is reported applied only after the drain applied it, and in the order it was queued`() {
        val ledger = InputLedger(capacity = 8)
        val numbers = (1L..5L).map { ledger.offer(request(it)) }
        assertEquals((1L..5L).toList(), numbers)
        assertEquals(0L, ledger.applied.seq)

        val order = ArrayList<Long>()
        val coveredWhileApplying = ArrayList<Long>()
        ledger.drain(nowMs = 1_000) {
            order += it.holdMs
            coveredWhileApplying += ledger.applied.seq
        }

        assertEquals((1L..5L).toList(), order)
        assertEquals(listOf(0L, 1L, 2L, 3L, 4L), coveredWhileApplying)
        assertEquals(InputLedger.Applied(seq = 5, atMs = 1_000), ledger.applied)
    }

    @Test
    fun `a drain with nothing queued leaves what was applied as it was`() {
        val ledger = InputLedger(capacity = 4)
        ledger.offer(request(1))
        ledger.drain(nowMs = 10) {}
        ledger.drain(nowMs = 20) { error("nothing is queued") }
        assertEquals(InputLedger.Applied(seq = 1, atMs = 10), ledger.applied)
    }

    @Test
    fun `a full queue takes no number, and the next input accepted continues the count`() {
        val ledger = InputLedger(capacity = 2)
        assertEquals(1L, ledger.offer(request(1)))
        assertEquals(2L, ledger.offer(request(2)))
        assertNull(ledger.offer(request(3)))
        ledger.drain(nowMs = 5) {}
        assertEquals(3L, ledger.offer(request(4)))
        val applied = ArrayList<Long>()
        ledger.drain(nowMs = 6) { applied += it.holdMs }
        assertEquals(listOf(4L), applied)
        assertEquals(3L, ledger.applied.seq)
    }

    @Test
    fun `inputs queued from many threads are drained in the order of their numbers`() {
        val threads = 8
        val perThread = 100
        val ledger = InputLedger(capacity = threads * perThread)
        val pool = Executors.newFixedThreadPool(threads)
        val start = CountDownLatch(1)
        val offered = java.util.concurrent.ConcurrentHashMap<Long, Long>()
        repeat(threads) { thread ->
            pool.execute {
                start.await()
                repeat(perThread) { i ->
                    val tag = (thread * perThread + i + 1).toLong()
                    offered[ledger.offer(request(tag))!!] = tag
                }
            }
        }
        start.countDown()
        pool.shutdown()
        assertTrue(pool.awaitTermination(10, TimeUnit.SECONDS))

        val drained = ArrayList<Long>()
        ledger.drain(nowMs = 0) { drained += it.holdMs }
        assertEquals((1L..(threads * perThread).toLong()).map { offered[it] }, drained)
        assertEquals((threads * perThread).toLong(), ledger.applied.seq)
    }
}
