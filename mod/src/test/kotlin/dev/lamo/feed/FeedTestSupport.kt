package dev.lamo.feed

/** A [FeedWorld] the test edits directly. [onSectionRead] runs on every call to [section], so tests can charge time for a read. */
internal class FakeFeedWorld(
    override val minY: Int = -16,
    override val height: Int = 48,
    var pose: FeedMessage.Pose? = FeedMessage.Pose(8.0, 0.0, 8.0, 0f, 0f),
) : FeedWorld {
    override val dimension = "minecraft:overworld"
    val contents = HashMap<SectionKey, SectionContent>()
    val loaded = LinkedHashSet<ColumnPos>()
    var entityList: List<EntityRecord> = emptyList()
    var onSectionRead: () -> Unit = {}

    val sectionYs get() = (minY shr 4) until ((minY + height) shr 4)

    fun load(pos: ColumnPos, contentAt: (Int) -> SectionContent) {
        loaded.add(pos)
        for (sy in sectionYs) contents[SectionKey(pos.cx, sy, pos.cz)] = contentAt(sy)
    }

    fun unload(pos: ColumnPos) {
        loaded.remove(pos)
        for (sy in sectionYs) contents.remove(SectionKey(pos.cx, sy, pos.cz))
    }

    override fun loadedColumns() = loaded.toList()

    override fun section(key: SectionKey): SectionContent? {
        onSectionRead()
        return if (ColumnPos(key.cx, key.cz) in loaded) contents[key] ?: SectionContent.Air else null
    }

    override fun paletteEntry(id: Int) = PaletteEntry(id, "test:block_$id", id % 2 == 0, id and 0xFFFFFF)

    override fun entityTypeName(type: Int) = "test:entity_$type"

    override fun entities() = entityList

    override fun pose() = pose
}

/** A [FeedSink] that keeps what it is offered, up to [capacity] items. */
internal class RecordingSink(var capacity: Int = Int.MAX_VALUE, var roomForSections: Boolean = true) : FeedSink {
    private val items = ArrayList<Outgoing>()

    override fun offer(item: Outgoing): Boolean = items.size < capacity && items.add(item)

    override fun hasRoomForSections() = roomForSections

    /** What was offered since the last call, as the messages a viewer would read. */
    fun take(): List<FeedMessage> = items.map { it.toMessage() }.also { items.clear() }
}

/** What a viewer knows after reading messages, and the rules it relies on: Hello first, ids in the palette before use, entity types named before use. */
internal class ViewerModel {
    class Held(val biome: String, val blockIds: IntArray?)

    var helloCount = 0
        private set
    var dimension: String? = null
        private set
    var pose: FeedMessage.Pose? = null
        private set
    var entities: List<EntityRecord> = emptyList()
        private set
    var snapshotDone: FeedMessage.SnapshotDone? = null
        private set
    var sectionMessagesBeforeSnapshotDone = 0
        private set
    var entityMessages = 0
        private set
    var poseMessages = 0
        private set
    val sections = HashMap<SectionKey, Held>()
    val redundantSections = ArrayList<SectionKey>()
    val order = ArrayList<SectionKey>()
    private val palette = HashMap<Int, PaletteEntry>()
    private val entityTypes = HashMap<Int, String>()

    fun apply(messages: List<FeedMessage>) = messages.forEach(::apply)

    fun apply(message: FeedMessage) {
        if (message is FeedMessage.Hello) {
            helloCount++
            dimension = message.dimension
            sections.clear()
            palette.clear()
            entityTypes.clear()
            snapshotDone = null
            sectionMessagesBeforeSnapshotDone = 0
            return
        }
        check(helloCount > 0) { "$message before Hello" }
        when (message) {
            is FeedMessage.Palette -> for (e in message.entries) check(palette.put(e.id, e) == null) { "palette id ${e.id} sent twice" }
            is FeedMessage.Section -> {
                for (id in message.ids) check(id in palette) { "block id $id used before its palette entry" }
                val blockIds = SectionPacking.unpack(PackedSection(message.ids, message.bits, message.longs))
                hold(SectionKey(message.cx, message.sy, message.cz), Held(message.biome, blockIds))
            }
            is FeedMessage.Clear -> hold(SectionKey(message.cx, message.sy, message.cz), Held("", null))
            is FeedMessage.Unload -> sections.keys.removeAll { it.cx == message.cx && it.cz == message.cz }
            is FeedMessage.EntityTypes -> for (n in message.names) check(entityTypes.put(n.index, n.name) == null) { "entity type ${n.index} named twice" }
            is FeedMessage.Entities -> {
                for (e in message.entities) check(e.type in entityTypes) { "entity type ${e.type} used before its name" }
                entities = message.entities
                entityMessages++
            }
            is FeedMessage.Pose -> {
                pose = message
                poseMessages++
            }
            is FeedMessage.SnapshotDone -> {
                check(snapshotDone == null) { "second SnapshotDone" }
                snapshotDone = message
            }
            is FeedMessage.Hello -> error("handled above")
        }
    }

    private fun hold(key: SectionKey, now: Held) {
        val before = sections[key]
        val unchanged = if (before == null) now.blockIds == null else before.biome == now.biome && before.blockIds contentEquals now.blockIds
        if (unchanged) redundantSections.add(key)
        sections[key] = now
        order.add(key)
        if (snapshotDone == null) sectionMessagesBeforeSnapshotDone++
    }
}
