package dev.lamo.feed

import java.util.BitSet
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue

/** What the feed thread encodes and writes. A section's blocks are packed there, not on the client thread. */
internal sealed interface Outgoing {
    class Wire(val message: FeedMessage) : Outgoing

    class Blocks(val key: SectionKey, val biome: String, val blockIds: IntArray) : Outgoing
}

internal fun Outgoing.toMessage(): FeedMessage = when (this) {
    is Outgoing.Wire -> message
    is Outgoing.Blocks -> SectionPacking.pack(blockIds).let { FeedMessage.Section(key.cx, key.sy, key.cz, biome, it.ids, it.bits, it.longs) }
}

internal interface FeedSink {
    /** False when the item was not taken: the viewer is too far behind or gone, and is dropped. */
    fun offer(item: Outgoing): Boolean

    /** True while the sink is far enough from full that bulk section data may be added. */
    fun hasRoomForSections(): Boolean
}

/** Changes the game reports from any thread; [FeedSync] takes them on the client thread. */
internal class WorldEvents {
    private val dirty = ConcurrentHashMap.newKeySet<SectionKey>()
    private val loaded = ConcurrentLinkedQueue<ColumnPos>()
    private val unloaded = ConcurrentLinkedQueue<ColumnPos>()

    fun sectionDirty(key: SectionKey) {
        dirty.add(key)
    }

    fun columnLoaded(pos: ColumnPos) {
        loaded.add(pos)
    }

    fun columnUnloaded(pos: ColumnPos) {
        unloaded.add(pos)
    }

    fun takeUnloaded(): List<ColumnPos> = drain(unloaded)

    fun takeLoaded(): List<ColumnPos> = drain(loaded)

    fun takeDirty(): List<SectionKey> {
        val keys = ArrayList<SectionKey>()
        val it = dirty.iterator()
        while (it.hasNext()) {
            keys.add(it.next())
            it.remove()
        }
        return keys
    }

    fun clear() {
        takeUnloaded()
        takeLoaded()
        takeDirty()
    }

    private fun drain(queue: ConcurrentLinkedQueue<ColumnPos>): List<ColumnPos> {
        val out = ArrayList<ColumnPos>()
        while (true) out.add(queue.poll() ?: return out)
    }
}

internal class SnapshotResult(val sections: Int, val millis: Double)

/**
 * One viewer's view of one level: what has been sent, and what is left to read. Built on connect (it sends Hello and queues every loaded section,
 * nearest the player first) and ticked on the client thread. A section is sent only when its content hash differs from the last one sent, and
 * a section never sent counts as air.
 */
internal class FeedSync(
    private val world: FeedWorld,
    private val sink: FeedSink,
    private val events: WorldEvents,
    private val clock: () -> Long = System::nanoTime,
    private val budgetNanos: Long = SECTION_BUDGET_NANOS,
) {
    private val sectionYs = (world.minY shr 4) until ((world.minY + world.height) shr 4)
    private val snapshot = ArrayDeque<SectionKey>()
    private val later = ArrayDeque<SectionKey>()
    private val queued = HashSet<SectionKey>()
    private val sent = HashMap<SectionKey, Long>()
    private val knownBlockIds = BitSet()
    private val knownEntityTypes = HashSet<Int>()
    private val startedAt = clock()
    private var snapshotSections = 0
    private var ticks = 0

    var failed = false
        private set

    var snapshotResult: SnapshotResult? = null
        private set

    init {
        emit(Outgoing.Wire(FeedMessage.Hello(world.dimension, world.minY, world.height)))
        queueSnapshot()
    }

    fun tick() {
        if (failed) return
        for (pos in events.takeUnloaded()) unload(pos)
        for (pos in events.takeLoaded()) sectionYs.forEach { enqueueLater(SectionKey(pos.cx, it, pos.cz)) }
        events.takeDirty().forEach(::enqueueLater)
        sendSections()
        if (ticks++ % ENTITY_EVERY_TICKS == 0) sendEntities()
        world.pose()?.let { emit(Outgoing.Wire(it)) }
    }

    private fun queueSnapshot() {
        val pose = world.pose()
        val playerCx = Math.floor(pose?.x ?: 0.0).toLong() shr 4
        val playerCz = Math.floor(pose?.z ?: 0.0).toLong() shr 4
        val playerSy = Math.floor(pose?.y ?: 0.0).toLong() shr 4
        fun distance(pos: ColumnPos) = (pos.cx - playerCx) * (pos.cx - playerCx) + (pos.cz - playerCz) * (pos.cz - playerCz)
        for (pos in world.loadedColumns().sortedBy(::distance)) {
            for (sy in sectionYs.sortedBy { Math.abs(it - playerSy) }) {
                val key = SectionKey(pos.cx, sy, pos.cz)
                queued.add(key)
                snapshot.addLast(key)
            }
        }
    }

    private fun unload(pos: ColumnPos) {
        for (sy in sectionYs) sent.remove(SectionKey(pos.cx, sy, pos.cz))
        emit(Outgoing.Wire(FeedMessage.Unload(pos.cx, pos.cz)))
    }

    private fun enqueueLater(key: SectionKey) {
        if (queued.add(key)) later.addLast(key)
    }

    private fun sendSections() {
        val start = clock()
        while (!failed && sink.hasRoomForSections()) {
            val fromSnapshot = snapshot.isNotEmpty()
            val key = (if (fromSnapshot) snapshot else later).removeFirstOrNull() ?: break
            queued.remove(key)
            sendSection(key, fromSnapshot)
            if (clock() - start >= budgetNanos) break
        }
        if (snapshotResult == null && snapshot.isEmpty() && !failed) {
            snapshotResult = SnapshotResult(snapshotSections, (clock() - startedAt) / 1e6)
            emit(Outgoing.Wire(FeedMessage.SnapshotDone(snapshotSections)))
        }
    }

    private fun sendSection(key: SectionKey, fromSnapshot: Boolean) {
        val content = world.section(key) ?: return
        val hash = hashOf(content)
        if ((sent[key] ?: AIR_HASH) == hash) return
        when (content) {
            SectionContent.Air -> emit(Outgoing.Wire(FeedMessage.Clear(key.cx, key.sy, key.cz)))
            is SectionContent.Blocks -> {
                sendNewPaletteEntries(content.blockIds)
                emit(Outgoing.Blocks(key, content.biome, content.blockIds))
            }
        }
        sent[key] = hash
        if (fromSnapshot) snapshotSections++
    }

    private fun sendNewPaletteEntries(blockIds: IntArray) {
        val fresh = ArrayList<PaletteEntry>()
        var previous = -1
        for (id in blockIds) {
            if (id == previous) continue
            previous = id
            if (!knownBlockIds.get(id)) {
                knownBlockIds.set(id)
                fresh.add(world.paletteEntry(id))
            }
        }
        if (fresh.isNotEmpty()) emit(Outgoing.Wire(FeedMessage.Palette(fresh)))
    }

    private fun sendEntities() {
        val entities = world.entities()
        val newTypes = entities.map { it.type }.distinct().filter(knownEntityTypes::add)
        if (newTypes.isNotEmpty()) emit(Outgoing.Wire(FeedMessage.EntityTypes(newTypes.map { EntityTypeName(it, world.entityTypeName(it)) })))
        emit(Outgoing.Wire(FeedMessage.Entities(entities)))
    }

    private fun emit(item: Outgoing) {
        if (!sink.offer(item)) failed = true
    }

    companion object {
        /** The most client-thread time one tick spends reading sections. A section read in progress finishes, so a tick can run over by one section. */
        const val SECTION_BUDGET_NANOS = 2_000_000L

        const val ENTITY_EVERY_TICKS = 2

        private const val AIR_HASH = 0L

        /** FNV-1a over the block ids and the biome. Never [AIR_HASH] for blocks. */
        internal fun hashOf(content: SectionContent): Long = when (content) {
            SectionContent.Air -> AIR_HASH
            is SectionContent.Blocks -> {
                var h = -3750763034362895579L
                for (id in content.blockIds) h = (h xor id.toLong()) * 1099511628211L
                h = (h xor content.biome.hashCode().toLong()) * 1099511628211L
                if (h == AIR_HASH) 1L else h
            }
        }
    }
}
