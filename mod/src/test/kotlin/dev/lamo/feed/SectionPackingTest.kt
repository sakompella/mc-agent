package dev.lamo.feed

import dev.hegel.HegelTest
import dev.hegel.Generators.integers
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class SectionPackingTest {
    private fun drawSection(tc: TestCase): IntArray = FeedGenerators.blockIds(tc, tc.draw(integers().min(1).max(SECTION_BLOCKS)))

    @HegelTest
    fun unpackingRestoresEverySection(tc: TestCase) {
        val ids = drawSection(tc)
        assertArrayEquals(ids, SectionPacking.unpack(SectionPacking.pack(ids)))
    }

    @HegelTest
    fun theLocalPaletteListsEachIdOnceInOrderOfFirstAppearance(tc: TestCase) {
        val ids = drawSection(tc)
        assertArrayEquals(ids.distinct().toIntArray(), SectionPacking.pack(ids).ids)
    }

    @HegelTest
    fun theIndexWidthIsTheSmallestThatHoldsThePalette(tc: TestCase) {
        val packed = SectionPacking.pack(drawSection(tc))
        val size = packed.ids.size
        val smallest = (0..12).first { (1 shl it) >= size }
        assertEquals(smallest, packed.bits)
        assertEquals(if (packed.bits == 0) 0 else (SECTION_BLOCKS + 64 / packed.bits - 1) / (64 / packed.bits), packed.longs.size)
    }

    @HegelTest
    fun unusedBitsAreZero(tc: TestCase) {
        val packed = SectionPacking.pack(drawSection(tc))
        if (packed.bits == 0) return
        val perLong = 64 / packed.bits
        for ((n, word) in packed.longs.withIndex()) {
            val usedHere = minOf(perLong, SECTION_BLOCKS - n * perLong) * packed.bits
            if (usedHere < 64) assertEquals(0L, word ushr usedHere, "long $n")
        }
    }

    @Test
    fun oneIdNeedsNoIndexBits() {
        val packed = SectionPacking.pack(IntArray(SECTION_BLOCKS) { 7 })
        assertArrayEquals(intArrayOf(7), packed.ids)
        assertEquals(0, packed.bits)
        assertEquals(0, packed.longs.size)
    }

    @Test
    fun aFullPaletteTakesTwelveBitsAndFiveIndicesPerLong() {
        val packed = SectionPacking.pack(IntArray(SECTION_BLOCKS) { it })
        assertEquals(12, packed.bits)
        assertEquals(820, packed.longs.size)
    }

    @Test
    fun twoIdsPackSixtyFourIndicesPerLong() {
        val packed = SectionPacking.pack(IntArray(SECTION_BLOCKS) { if (it == 1) 9 else 3 })
        assertArrayEquals(intArrayOf(3, 9), packed.ids)
        assertEquals(1, packed.bits)
        assertEquals(64, packed.longs.size)
        assertEquals(2L, packed.longs[0])
    }

    @Test
    fun aSectionHasExactly4096Blocks() {
        assertThrows<IllegalArgumentException> { SectionPacking.pack(IntArray(SECTION_BLOCKS - 1)) }
    }
}
