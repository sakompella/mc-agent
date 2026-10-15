package dev.lamo.feed

/** A section's blocks as a local palette plus bit-packed indices into it. [bits] is 0 when the palette has one entry and [longs] is empty. */
internal class PackedSection(val ids: IntArray, val bits: Int, val longs: LongArray) {
    override fun equals(other: Any?) = other is PackedSection && ids.contentEquals(other.ids) && bits == other.bits && longs.contentEquals(other.longs)

    override fun hashCode() = 31 * (31 * ids.contentHashCode() + bits) + longs.contentHashCode()
}

internal object SectionPacking {
    fun bitsFor(paletteSize: Int): Int = if (paletteSize <= 1) 0 else maxOf(1, 32 - Integer.numberOfLeadingZeros(paletteSize - 1))

    fun longsFor(bits: Int): Int = if (bits == 0) 0 else (SECTION_BLOCKS + 64 / bits - 1) / (64 / bits)

    /** Packs the global block ids of a section, in index order `(y * 16 + z) * 16 + x`. The local palette lists ids in order of first appearance. */
    fun pack(blockIds: IntArray): PackedSection {
        require(blockIds.size == SECTION_BLOCKS) { "A section has $SECTION_BLOCKS blocks" }
        val local = HashMap<Int, Int>()
        val palette = ArrayList<Int>()
        val indices = IntArray(SECTION_BLOCKS)
        var lastId = 0
        var lastIndex = -1
        for (i in 0 until SECTION_BLOCKS) {
            val id = blockIds[i]
            if (lastIndex < 0 || id != lastId) {
                lastIndex = local.getOrPut(id) { palette.add(id); palette.size - 1 }
                lastId = id
            }
            indices[i] = lastIndex
        }
        val bits = bitsFor(palette.size)
        if (bits == 0) return PackedSection(palette.toIntArray(), 0, LongArray(0))
        val perLong = 64 / bits
        val longs = LongArray(longsFor(bits))
        for (i in 0 until SECTION_BLOCKS) longs[i / perLong] = longs[i / perLong] or (indices[i].toLong() shl ((i % perLong) * bits))
        return PackedSection(palette.toIntArray(), bits, longs)
    }

    /** The global block ids of a section in index order. */
    fun unpack(section: PackedSection): IntArray {
        if (section.bits == 0) return IntArray(SECTION_BLOCKS) { section.ids[0] }
        val perLong = 64 / section.bits
        val mask = (1L shl section.bits) - 1
        return IntArray(SECTION_BLOCKS) { i -> section.ids[((section.longs[i / perLong] ushr ((i % perLong) * section.bits)) and mask).toInt()] }
    }
}
