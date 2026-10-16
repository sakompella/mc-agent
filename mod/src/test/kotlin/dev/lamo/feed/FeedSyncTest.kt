package dev.lamo.feed

import dev.hegel.Generators.booleans
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class FeedSyncTest {
    private val columns = (-1..1).flatMap { x -> (-1..1).map { z -> ColumnPos(x, z) } }

    private fun content(tc: TestCase): SectionContent =
        if (tc.draw(booleans())) {
            SectionContent.Air
        } else {
            val biome = tc.draw(sampledFrom("minecraft:plains", "minecraft:desert"))
            SectionContent.Blocks(biome, fewBlockIds(tc))
        }

    /** Block ids 0..9 in a section: one fill and up to five other blocks, so a failing case shrinks fast. */
    private fun fewBlockIds(tc: TestCase): IntArray {
        val fill = tc.draw(integers().min(0).max(9))
        val ids = IntArray(SECTION_BLOCKS) { fill }
        repeat(tc.draw(integers().min(0).max(5))) { ids[tc.draw(integers().min(0).max(SECTION_BLOCKS - 1))] = tc.draw(integers().min(0).max(9)) }
        return ids
    }

    private fun loadedColumn(tc: TestCase, world: FakeFeedWorld): ColumnPos? = if (world.loaded.isEmpty()) null else tc.draw(sampledFrom(world.loaded.toList()))

    /** The viewer holds a section exactly when its column is loaded and it has blocks; a section it was not sent is air. */
    private fun same(held: ViewerModel.Held?, world: SectionContent?): Boolean = when (world) {
        null -> held == null
        SectionContent.Air -> held == null || held.blockIds == null
        is SectionContent.Blocks -> held != null && held.biome == world.biome && held.blockIds contentEquals world.blockIds
    }

    @HegelTest
    fun whateverHappensTheViewerEndsUpWithTheLoadedWorld(tc: TestCase) {
        val world = FakeFeedWorld()
        columns.filter { tc.draw(booleans()) }.forEach { pos -> world.load(pos) { content(tc) } }
        val events = WorldEvents()
        val sink = RecordingSink()
        var now = 0L
        val sync = FeedSync(world, sink, events, clock = { now++ }, budgetNanos = tc.draw(integers().min(1).max(8)).toLong())
        val viewer = ViewerModel()
        viewer.apply(sink.take())
        fun tick() {
            sync.tick()
            viewer.apply(sink.take())
        }
        repeat(tc.draw(integers().min(0).max(25))) {
            when (tc.draw(sampledFrom("change", "touch", "load", "unload", "reload", "tick"))) {
                "change" -> loadedColumn(tc, world)?.let { pos ->
                    val key = SectionKey(pos.cx, tc.draw(sampledFrom(world.sectionYs.toList())), pos.cz)
                    world.contents[key] = content(tc)
                    events.sectionDirty(key)
                }
                "touch" -> events.sectionDirty(SectionKey(tc.draw(sampledFrom(columns)).cx, tc.draw(sampledFrom(world.sectionYs.toList())), 0))
                "load" -> tc.draw(sampledFrom(columns)).let { pos ->
                    world.load(pos) { content(tc) }
                    events.columnLoaded(pos)
                }
                "unload" -> tc.draw(sampledFrom(columns)).let { pos ->
                    world.unload(pos)
                    events.columnUnloaded(pos)
                }
                "reload" -> loadedColumn(tc, world)?.let { pos ->
                    val kept = world.sectionYs.map { world.contents.getValue(SectionKey(pos.cx, it, pos.cz)) }
                    world.unload(pos)
                    events.columnUnloaded(pos)
                    world.load(pos) { kept[it - (world.minY shr 4)] }
                    events.columnLoaded(pos)
                }
                else -> tick()
            }
        }
        repeat(150) { tick() }

        assertEquals(1, viewer.helloCount)
        assertEquals(emptyList<SectionKey>(), viewer.redundantSections, "sections sent again without a change")
        for (pos in columns) {
            for (sy in world.sectionYs) {
                val key = SectionKey(pos.cx, sy, pos.cz)
                val expected = if (pos in world.loaded) world.contents[key] else null
                assertTrue(same(viewer.sections[key], expected), "section $key: viewer ${viewer.sections[key]}, world $expected")
            }
        }
    }

    @HegelTest
    fun theSnapshotCoversEveryLoadedSectionNearestTheNearestFirst(tc: TestCase) {
        val pose = FeedMessage.Pose(tc.draw(integers().min(-100).max(100)).toDouble(), tc.draw(integers().min(-30).max(30)).toDouble(), tc.draw(integers().min(-100).max(100)).toDouble(), 0f, 0f)
        val world = FakeFeedWorld(pose = pose)
        val loaded = (-4..4).flatMap { x -> (-4..4).map { z -> ColumnPos(x, z) } }.filter { tc.draw(booleans()) }
        loaded.forEach { world.load(it) { sy -> if (sy % 2 == 0) SectionContent.Air else SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 1 }) } }
        val sink = RecordingSink()
        val sync = FeedSync(world, sink, WorldEvents(), budgetNanos = Long.MAX_VALUE)
        sync.tick()
        val viewer = ViewerModel().also { it.apply(sink.take()) }

        val expected = loaded.flatMap { pos -> world.sectionYs.filter { it % 2 != 0 }.map { SectionKey(pos.cx, it, pos.cz) } }
        assertEquals(expected.toSet(), viewer.order.toSet())
        assertEquals(expected.size, viewer.order.size)
        assertEquals(expected.size, viewer.snapshotDone?.sections)
        assertEquals(expected.size, viewer.sectionMessagesBeforeSnapshotDone)
        val playerCx = Math.floorDiv(Math.floor(pose.x).toInt(), 16)
        val playerCz = Math.floorDiv(Math.floor(pose.z).toInt(), 16)
        val playerSy = Math.floorDiv(Math.floor(pose.y).toInt(), 16)
        val byColumn = viewer.order.groupBy { ColumnPos(it.cx, it.cz) }
        val columnOrder = viewer.order.map { ColumnPos(it.cx, it.cz) }.distinct()
        assertEquals(columnOrder.size, viewer.order.zipWithNext().count { (a, b) -> a.cx != b.cx || a.cz != b.cz } + (if (viewer.order.isEmpty()) 0 else 1), "a column's sections are not together")
        val distances = columnOrder.map { (it.cx - playerCx) * (it.cx - playerCx) + (it.cz - playerCz) * (it.cz - playerCz) }
        assertEquals(distances.sorted(), distances)
        for (column in byColumn.values) {
            val heights = column.map { Math.abs(it.sy - playerSy) }
            assertEquals(heights.sorted(), heights)
        }
    }

    @HegelTest
    fun aTickReadsAsManySectionsAsItsBudgetPaysFor(tc: TestCase) {
        val cost = tc.draw(integers().min(1).max(50)).toLong()
        val budget = tc.draw(integers().min(1).max(500)).toLong()
        val world = FakeFeedWorld()
        columns.forEach { world.load(it) { sy -> SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { sy + 3 }) } }
        var now = 0L
        var reads = 0
        world.onSectionRead = {
            now += cost
            reads++
        }
        val sync = FeedSync(world, RecordingSink(), WorldEvents(), clock = { now }, budgetNanos = budget)
        val total = columns.size * world.sectionYs.count()
        val perTick = ((budget + cost - 1) / cost).toInt()
        var remaining = total
        while (sync.snapshotResult == null) {
            reads = 0
            sync.tick()
            assertEquals(minOf(perTick, remaining), reads)
            remaining -= reads
        }
        assertEquals(0, remaining)
    }

    @HegelTest
    fun entitiesComeAtHalfTheTickRateWithTheirTypesNamedFirst(tc: TestCase) {
        val world = FakeFeedWorld()
        val sink = RecordingSink()
        val sync = FeedSync(world, sink, WorldEvents())
        val viewer = ViewerModel().also { it.apply(sink.take()) }
        val ticks = tc.draw(integers().min(1).max(20))
        repeat(ticks) {
            world.entityList = tc.draw(lists(integers().min(0).max(0xFFFF).map { EntityRecord(it, it % 12, 0f, 0f, 0f, 0f, 0f) }).maxSize(8))
            sync.tick()
            viewer.apply(sink.take())
        }
        assertEquals((ticks + FeedSync.ENTITY_EVERY_TICKS - 1) / FeedSync.ENTITY_EVERY_TICKS, viewer.entityMessages)
        assertEquals(ticks, viewer.poseMessages)
    }

    @Test
    fun helloNamesTheLevelAndComesFirst() {
        val sink = RecordingSink()
        FeedSync(FakeFeedWorld(minY = -64, height = 384), sink, WorldEvents())
        assertEquals(listOf<FeedMessage>(FeedMessage.Hello("minecraft:overworld", -64, 384)), sink.take())
    }

    @Test
    fun anEmptyWorldIsDoneAtOnce() {
        val sink = RecordingSink()
        val sync = FeedSync(FakeFeedWorld(pose = null), sink, WorldEvents())
        sync.tick()
        assertEquals(listOf(FeedMessage.Hello("minecraft:overworld", -16, 48), FeedMessage.SnapshotDone(0), FeedMessage.Entities(emptyList())), sink.take())
    }

    @Test
    fun aFullSinkFailsTheSyncAndStopsIt() {
        val sink = RecordingSink(capacity = 3)
        val world = FakeFeedWorld().also { w -> columns.forEach { c -> w.load(c) { SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 1 }) } } }
        val sync = FeedSync(world, sink, WorldEvents(), budgetNanos = Long.MAX_VALUE)
        sync.tick()
        assertTrue(sync.failed)
        sink.take()
        sync.tick()
        assertEquals(emptyList<FeedMessage>(), sink.take())
    }

    @Test
    fun noRoomHoldsBackSectionsButNotThePose() {
        val sink = RecordingSink(roomForSections = false)
        val world = FakeFeedWorld().also { it.load(ColumnPos(0, 0)) { SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 1 }) } }
        val sync = FeedSync(world, sink, WorldEvents(), budgetNanos = Long.MAX_VALUE)
        sync.tick()
        assertEquals(listOf("Hello", "Entities", "Pose"), sink.take().map { it::class.simpleName })
        assertFalse(sync.failed)
        sink.roomForSections = true
        sync.tick()
        val after = sink.take()
        assertEquals(3, after.count { it is FeedMessage.Section })
        assertTrue(after.any { it is FeedMessage.SnapshotDone })
    }

    @Test
    fun airIsClearedOnlyOverBlocksTheViewerWasSent() {
        val sink = RecordingSink()
        val events = WorldEvents()
        val key = SectionKey(0, 0, 0)
        val world = FakeFeedWorld().also { it.load(ColumnPos(0, 0)) { SectionContent.Air } }
        val sync = FeedSync(world, sink, events, budgetNanos = Long.MAX_VALUE)
        sync.tick()
        assertEquals(listOf(FeedMessage.Hello("minecraft:overworld", -16, 48), FeedMessage.SnapshotDone(0)), sink.take().filter { it is FeedMessage.Hello || it is FeedMessage.SnapshotDone || it is FeedMessage.Clear })

        events.sectionDirty(key)
        sync.tick()
        assertEquals(emptyList<FeedMessage>(), sink.take().filter { it is FeedMessage.Clear })

        world.contents[key] = SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 5 })
        events.sectionDirty(key)
        sync.tick()
        world.contents[key] = SectionContent.Air
        events.sectionDirty(key)
        sync.tick()
        assertEquals(listOf(FeedMessage.Clear(0, 0, 0)), sink.take().filter { it is FeedMessage.Clear })
    }

    @Test
    fun aLightOnlyDirtyMarkSendsNothing() {
        val sink = RecordingSink()
        val events = WorldEvents()
        val world = FakeFeedWorld().also { it.load(ColumnPos(0, 0)) { SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 5 }) } }
        val sync = FeedSync(world, sink, events, budgetNanos = Long.MAX_VALUE)
        sync.tick()
        sink.take()
        events.sectionDirty(SectionKey(0, 0, 0))
        sync.tick()
        assertEquals(listOf("Pose"), sink.take().map { it::class.simpleName })
        world.contents[SectionKey(0, 0, 0)] = SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 6 })
        events.sectionDirty(SectionKey(0, 0, 0))
        sync.tick()
        assertEquals(listOf("Palette", "Section", "Entities", "Pose"), sink.take().map { it::class.simpleName })
    }

    @HegelTest
    fun sectionKeysKeepTheirCoordinates(tc: TestCase) {
        val cx = tc.draw(integers().min(-(1 shl 25)).max((1 shl 25) - 1))
        val cz = tc.draw(integers().min(-(1 shl 25)).max((1 shl 25) - 1))
        val sy = tc.draw(integers().min(-2048).max(2047))
        val key = SectionKey(cx, sy, cz)
        assertEquals(Triple(cx, sy, cz), Triple(key.cx, key.sy, key.cz))
    }
}
