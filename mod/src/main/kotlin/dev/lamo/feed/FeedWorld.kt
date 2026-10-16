package dev.lamo.feed

/** A section's place in the world: [cx] and [cz] in chunks, [sy] in sections (a block's y shr 4). Each fits its slot of [packed], so keys compare and hash as longs. */
@JvmInline
internal value class SectionKey(val packed: Long) {
    constructor(cx: Int, sy: Int, cz: Int) : this(
        ((cx.toLong() and COLUMN_MASK) shl 38) or ((cz.toLong() and COLUMN_MASK) shl 12) or (sy.toLong() and SECTION_MASK),
    )

    val cx: Int get() = (packed shr 38).toInt()
    val cz: Int get() = ((packed shl 26) shr 38).toInt()
    val sy: Int get() = ((packed shl 52) shr 52).toInt()

    private companion object {
        const val COLUMN_MASK = (1L shl 26) - 1
        const val SECTION_MASK = (1L shl 12) - 1
    }
}

internal data class ColumnPos(val cx: Int, val cz: Int)

internal sealed interface SectionContent {
    data object Air : SectionContent

    /** [blockIds] are global block ids in index order `(y * 16 + z) * 16 + x`; [biome] is one name for the whole section, empty when unknown. */
    class Blocks(val biome: String, val blockIds: IntArray) : SectionContent
}

/** What the feed reads from the client level. Implemented over Minecraft by [MinecraftFeedWorld]; every call is made on the client thread. */
internal interface FeedWorld {
    val dimension: String
    val minY: Int
    val height: Int

    fun loadedColumns(): List<ColumnPos>

    /** The section's content, or null while its column is not loaded. */
    fun section(key: SectionKey): SectionContent?

    fun paletteEntry(id: Int): PaletteEntry

    fun entityTypeName(type: Int): String

    /** The entities in view except the local player. */
    fun entities(): List<EntityRecord>

    fun pose(): FeedMessage.Pose?
}
