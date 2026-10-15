package dev.lamo

import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.constraints.LongRange
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FrameReadsTest {
    private fun reads(vararg frames: Pair<Long, Long>) = frames.fold(emptyList<FrameRead<String>>()) { kept, (id, at) -> FrameReads.added(kept, FrameRead(id, at, "read $id")) }

    @Test
    fun aReadIsServedOnlyForItsOwnFrame() {
        val kept = reads(7L to 100L, 8L to 200L)
        assertEquals(7L, FrameReads.forFrame(kept, 7, 300)?.frameId)
        assertEquals(8L, FrameReads.forFrame(kept, 8, 300)?.frameId)
        assertNull(FrameReads.forFrame(kept, 9, 300))
        assertNull(FrameReads.forFrame(kept, 6, 300))
    }

    @Test
    fun aReadPastTheLeaseIsNeverServed() {
        val kept = reads(7L to 0L)
        assertEquals(7L, FrameReads.forFrame(kept, 7, FrameReads.LEASE_NS)?.frameId)
        assertNull(FrameReads.forFrame(kept, 7, FrameReads.LEASE_NS + 1))
    }

    @Test
    fun onlyTheNewestAreKept() {
        val kept = reads(*(1L..20L).map { it to it }.toTypedArray())
        assertEquals((13L..20L).toList(), kept.map { it.frameId })
    }

    @Property
    fun aLeaseIsNeverShortened(@ForAll @LongRange(min = Long.MIN_VALUE, max = Long.MAX_VALUE) a: Long, @ForAll @LongRange(min = -4_000_000_000L, max = 4_000_000_000L) step: Long) {
        val b = a + step
        val later = FrameReads.later(a, b)
        assertEquals(if (step > 0) b else a, later)
    }

    @Test
    fun eachKindOfReadHasItsOwnLease() {
        val grid = ReadLease<String>("grid", 0)
        val crosshair = ReadLease<String>("crosshair", 0)
        assertFalse(grid.wanted(1))
        assertNull(grid.request(1, 10))
        assertTrue(grid.wanted(10 + FrameReads.LEASE_NS))
        assertFalse(grid.wanted(11 + FrameReads.LEASE_NS))
        assertFalse(crosshair.wanted(10))
    }

    @Test
    fun aRequestServesTheFrameItAsksForAndLapsingDropsEverything() {
        val lease = ReadLease<String>("crosshair", 0)
        lease.add(FrameRead(4, 50, "four"))
        assertEquals("four", lease.request(4, 100)?.report)
        assertNull(lease.request(5, 100))
        lease.lapse()
        assertNull(lease.request(4, 100))
    }
}
