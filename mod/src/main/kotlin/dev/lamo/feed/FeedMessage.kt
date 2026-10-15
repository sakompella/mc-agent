package dev.lamo.feed

/** One message of the viewer feed, wire format v1 (docs/VIEWER_FEED.md). Integers are as wide as the wire field they travel in. */
internal sealed interface FeedMessage {
    val type: Int

    /** Sent first on each connection and again when the client level changes. The reader drops all world state. */
    data class Hello(val dimension: String, val minY: Int, val height: Int) : FeedMessage {
        override val type get() = HELLO
    }

    data class Palette(val entries: List<PaletteEntry>) : FeedMessage {
        override val type get() = PALETTE
    }

    /** [ids] is the section's local palette of global ids; [bits] and [longs] are as packed by [SectionPacking]. */
    class Section(val cx: Int, val sy: Int, val cz: Int, val biome: String, val ids: IntArray, val bits: Int, val longs: LongArray) : FeedMessage {
        override val type get() = SECTION

        override fun equals(other: Any?) = other is Section && cx == other.cx && sy == other.sy && cz == other.cz && biome == other.biome &&
            ids.contentEquals(other.ids) && bits == other.bits && longs.contentEquals(other.longs)

        override fun hashCode() = listOf(cx, sy, cz, biome, ids.contentHashCode(), bits, longs.contentHashCode()).hashCode()

        override fun toString() = "Section($cx, $sy, $cz, $biome, ids=${ids.size}, bits=$bits)"
    }

    /** A section sent before is now all air. A section never sent is air already. */
    data class Clear(val cx: Int, val sy: Int, val cz: Int) : FeedMessage {
        override val type get() = CLEAR
    }

    /** The column is gone. */
    data class Unload(val cx: Int, val cz: Int) : FeedMessage {
        override val type get() = UNLOAD
    }

    data class EntityTypes(val names: List<EntityTypeName>) : FeedMessage {
        override val type get() = ENTITY_TYPES
    }

    /** The full set of entities in view; it replaces the previous set. */
    data class Entities(val entities: List<EntityRecord>) : FeedMessage {
        override val type get() = ENTITIES
    }

    /** The local player. */
    data class Pose(val x: Double, val y: Double, val z: Double, val yaw: Float, val pitch: Float) : FeedMessage {
        override val type get() = POSE
    }

    /** After the initial snapshot: [sections] counts the SECTION and CLEAR messages sent in it, which are the non-air sections. */
    data class SnapshotDone(val sections: Int) : FeedMessage {
        override val type get() = SNAPSHOT_DONE
    }

    companion object {
        const val VERSION = 1
        const val HELLO = 1
        const val PALETTE = 2
        const val SECTION = 3
        const val CLEAR = 4
        const val UNLOAD = 5
        const val ENTITY_TYPES = 6
        const val ENTITIES = 7
        const val POSE = 8
        const val SNAPSHOT_DONE = 9
    }
}

internal const val SECTION_BLOCKS = 4096

/** [rgb] is the map colour as 0xRRGGBB; [solid] is `isSolidRender`. */
internal data class PaletteEntry(val id: Int, val state: String, val solid: Boolean, val rgb: Int)

internal data class EntityTypeName(val index: Int, val name: String)

internal data class EntityRecord(val id: Int, val type: Int, val x: Float, val y: Float, val z: Float, val yaw: Float, val pitch: Float)
