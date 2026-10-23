package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class LegacyControlTest {
    private fun request(n: Long) = InputRequest(holdMs = n)

    @Test
    fun `an input is reported applied only after the tick applied it, and in the order it was queued`() {
        val control = ControlSession(capacity = 8)
        val numbers = (1L..5L).map { control.legacy(request(it), 0).first }
        assertEquals((1L..5L).toList(), numbers)
        assertEquals(0L, control.applied.seq)

        val order = ArrayList<Long>()
        val coveredWhileApplying = ArrayList<Long>()
        control.tick(now = 1_000, releaseKeys = {}, heldKeys = { emptyList() }, apply = {
            order += it.holdMs
            coveredWhileApplying += control.applied.seq
            true
        })

        assertEquals((1L..5L).toList(), order)
        assertEquals(listOf(0L, 1L, 2L, 3L, 4L), coveredWhileApplying)
        assertEquals(ControlSession.Applied(seq = 5, atMs = 1_000), control.applied)
    }

    @Test
    fun `what was applied says when the bridge received its newest input`() {
        val control = ControlSession(capacity = 4)
        control.legacy(request(1), now = 900)
        control.legacy(request(2), now = 950)
        control.tick(now = 1_000, releaseKeys = {}, heldKeys = { emptyList() }, apply = { true })
        assertEquals(ControlSession.Applied(seq = 2, atMs = 1_000, receivedAtMs = 950), control.applied)
    }

    @Test
    fun `a tick with nothing queued leaves what was applied as it was`() {
        val control = ControlSession(capacity = 4)
        control.legacy(request(1), 0)
        control.tick(now = 10, releaseKeys = {}, heldKeys = { emptyList() }, apply = { true })
        control.tick(now = 20, releaseKeys = {}, heldKeys = { emptyList() }, apply = { error("nothing is queued") })
        assertEquals(ControlSession.Applied(seq = 1, atMs = 10), control.applied)
    }

    @Test
    fun `a full queue takes no number, and the next input accepted continues the count`() {
        val control = ControlSession(capacity = 2)
        assertEquals(1L, control.legacy(request(1), 0).first)
        assertEquals(2L, control.legacy(request(2), 0).first)
        assertNull(control.legacy(request(3), 0).first)
        control.tick(now = 5, releaseKeys = {}, heldKeys = { emptyList() }, apply = { true })
        assertEquals(3L, control.legacy(request(4), 0).first)
        val applied = ArrayList<Long>()
        control.tick(now = 6, releaseKeys = {}, heldKeys = { emptyList() }, apply = { applied += it.holdMs; true })
        assertEquals(listOf(4L), applied)
        assertEquals(3L, control.applied.seq)
    }

    @Test
    fun `inputs queued from many threads are drained in the order of their numbers`() {
        val threads = 8
        val perThread = 100
        val control = ControlSession(capacity = threads * perThread)
        val pool = Executors.newFixedThreadPool(threads)
        val start = CountDownLatch(1)
        val offered = java.util.concurrent.ConcurrentHashMap<Long, Long>()
        repeat(threads) { thread ->
            pool.execute {
                start.await()
                repeat(perThread) { i ->
                    val tag = (thread * perThread + i + 1).toLong()
                    offered[control.legacy(request(tag), 0).first!!] = tag
                }
            }
        }
        start.countDown()
        pool.shutdown()
        assertTrue(pool.awaitTermination(10, TimeUnit.SECONDS))

        val drained = ArrayList<Long>()
        control.tick(now = 0, releaseKeys = {}, heldKeys = { emptyList() }, apply = { drained += it.holdMs; true })
        assertEquals((1L..(threads * perThread).toLong()).map { offered[it] }, drained)
        assertEquals((threads * perThread).toLong(), control.applied.seq)
    }

    @HegelTest
    fun `the applied number covers every input drained, and the refused numbers are exactly those the apply step refused, the newest few`(tc: TestCase) {
        val rounds = tc.draw(lists(lists(booleans()).maxSize(120)).maxSize(4), "which inputs each round refuses")
        val control = ControlSession(capacity = 128)
        val refusedByNumber = HashSet<Long>()
        var drained = 0L
        for (round in rounds) {
            val tags = round.indices.map { drained + it + 1 }
            tags.forEach { assertEquals(it, control.legacy(request(it), 0).first) }
            round.forEachIndexed { i, refuses -> if (refuses) refusedByNumber += tags[i] }
            control.tick(now = 1, releaseKeys = {}, heldKeys = { emptyList() }, apply = { it.holdMs !in refusedByNumber })
            drained += round.size
            assertEquals(drained, control.applied.seq)
        }
        assertEquals(refusedByNumber.sorted().takeLast(64), control.applied.refused)
    }
}
