package dev.lamo

import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.constraints.LongRange
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class FrameGridsTest {
    private val report = HeightGridReport("grid lined up with your view", List(5) { List(5) { "?" } })

    private fun grids(vararg frames: Pair<Long, Long>) = frames.fold(emptyList<FrameGrid>()) { kept, (id, at) -> FrameGrids.added(kept, FrameGrid(id, at, report)) }

    @Test
    fun aGridIsServedOnlyForItsOwnFrame() {
        val kept = grids(7L to 100L, 8L to 200L)
        assertEquals(7L, FrameGrids.forFrame(kept, 7, 300)?.frameId)
        assertEquals(8L, FrameGrids.forFrame(kept, 8, 300)?.frameId)
        assertNull(FrameGrids.forFrame(kept, 9, 300))
        assertNull(FrameGrids.forFrame(kept, 6, 300))
    }

    @Test
    fun aGridPastTheLeaseIsNeverServed() {
        val kept = grids(7L to 0L)
        assertEquals(7L, FrameGrids.forFrame(kept, 7, FrameGrids.LEASE_NS)?.frameId)
        assertNull(FrameGrids.forFrame(kept, 7, FrameGrids.LEASE_NS + 1))
    }

    @Test
    fun onlyTheNewestAreKept() {
        val kept = grids(*(1L..20L).map { it to it }.toTypedArray())
        assertEquals((13L..20L).toList(), kept.map { it.frameId })
    }

    @Property
    fun aLeaseIsNeverShortened(@ForAll @LongRange(min = Long.MIN_VALUE, max = Long.MAX_VALUE) a: Long, @ForAll @LongRange(min = -4_000_000_000L, max = 4_000_000_000L) step: Long) {
        val b = a + step
        val later = FrameGrids.later(a, b)
        assertEquals(if (step > 0) b else a, later)
    }
}
