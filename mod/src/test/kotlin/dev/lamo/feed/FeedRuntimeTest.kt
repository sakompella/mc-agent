package dev.lamo.feed

import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.Socket

class FeedRuntimeTest {
    private val closeables = ArrayList<AutoCloseable>()

    private fun <T : AutoCloseable> own(item: T): T = item.also { closeables.add(it) }

    @AfterEach
    fun close() = closeables.asReversed().forEach { it.close() }

    private val grass = SectionContent.Blocks("minecraft:plains", IntArray(SECTION_BLOCKS) { if (it < 256) 2 else 0 })

    private fun world(vararg columns: ColumnPos) = FakeFeedWorld().also { w -> columns.forEach { c -> w.load(c) { sy -> if (sy == 0) grass else SectionContent.Air } } }

    private fun feed(world: FeedWorld? = world(ColumnPos(0, 0), ColumnPos(1, 0))) = own(FeedRuntime(0, TOKEN, { world }))

    @Test
    fun aViewerWithTheTokenGetsHelloTheSnapshotAndThenChanges() {
        val world = world(ColumnPos(0, 0), ColumnPos(1, 0)).also { it.entityList = listOf(EntityRecord(7, 4, 1f, 2f, 3f, 4f, 5f)) }
        val feed = feed(world)
        val stream = own(FeedStream(feed.port))
        assertEquals(200, stream.status)
        val viewer = ViewerModel()
        stream.pump(viewer, tick = feed::tick) { viewer.snapshotDone != null && viewer.entities.isNotEmpty() && viewer.pose != null }

        assertEquals(1, viewer.helloCount)
        assertEquals("minecraft:overworld", viewer.dimension)
        assertEquals(6, viewer.snapshotDone?.sections)
        assertEquals(listOf(EntityRecord(7, 4, 1f, 2f, 3f, 4f, 5f)), viewer.entities)
        assertEquals(8.0, viewer.pose?.x)
        assertTrue(viewer.sections.getValue(SectionKey(1, 0, 0)).blockIds.contentEquals(grass.blockIds))

        world.contents[SectionKey(1, 0, 0)] = SectionContent.Air
        feed.sectionDirty(1, 0, 0)
        world.unload(ColumnPos(0, 0))
        feed.columnUnloaded(0, 0)
        stream.pump(viewer, tick = feed::tick) { viewer.sections.keys.none { it.cx == 0 } && viewer.sections[SectionKey(1, 0, 0)]?.blockIds == null }
        assertEquals(emptyList<SectionKey>(), viewer.redundantSections)
    }

    @Test
    fun statsCountWhatWasSentAndAreServedOnlyWithTheToken() {
        val feed = feed()
        val stream = own(FeedStream(feed.port))
        val viewer = ViewerModel()
        stream.pump(viewer, tick = feed::tick) { viewer.snapshotDone != null }
        repeat(5) { feed.tick() }

        assertEquals(401, request(feed.port, "/feed-stats").statusCode())
        val response = request(feed.port, "/feed-stats", bearer(TOKEN))
        assertEquals(200, response.statusCode())
        val stats = JsonParser.parseString(response.body()).asJsonObject
        assertTrue(stats["connected"].asBoolean)
        assertEquals(6, stats["snapshot_sections"].asInt)
        assertTrue(stats["sections_sent"].asLong >= 6)
        assertTrue(stats["bytes_sent"].asLong > 0)
        assertTrue(stats["ticks"].asLong >= 5)
        assertTrue(stats["tick_max_ms"].asDouble >= stats["tick_p99_ms"].asDouble)
        assertTrue(stats["tick_p99_ms"].asDouble >= 0.0 && stats["tick_mean_ms"].asDouble <= stats["tick_max_ms"].asDouble)
        assertEquals(1, stats["clients_accepted"].asInt)
    }

    @Test
    fun aNewConnectionReplacesTheOldOneAndStartsFromASnapshot() {
        val feed = feed()
        val first = own(FeedStream(feed.port))
        val firstViewer = ViewerModel()
        first.pump(firstViewer, tick = feed::tick) { firstViewer.snapshotDone != null }
        val second = own(FeedStream(feed.port))
        val secondViewer = ViewerModel()
        second.pump(secondViewer, tick = feed::tick) { secondViewer.snapshotDone != null }

        first.awaitEnd()
        assertEquals(1, secondViewer.helloCount)
        assertEquals(6, secondViewer.snapshotDone?.sections)
        assertEquals(2, JsonParser.parseString(request(feed.port, "/feed-stats", bearer(TOKEN)).body()).asJsonObject["clients_accepted"].asInt)
    }

    @Test
    fun aNewLevelStartsOverWithAFreshHello() {
        var current: FeedWorld? = world(ColumnPos(0, 0))
        val feed = own(FeedRuntime(0, TOKEN, { current }))
        val stream = own(FeedStream(feed.port))
        val viewer = ViewerModel()
        stream.pump(viewer, tick = feed::tick) { viewer.snapshotDone != null }

        current = null
        repeat(3) { feed.tick() }
        current = world(ColumnPos(5, 5), ColumnPos(5, 6), ColumnPos(6, 6))
        stream.pump(viewer, tick = feed::tick) { viewer.helloCount == 2 && viewer.snapshotDone != null }

        assertEquals(9, viewer.snapshotDone?.sections)
        assertEquals(setOf(5, 6), viewer.sections.keys.map { it.cx }.toSet())
    }

    @Test
    fun withNoViewerATickTouchesNothingAndHooksStoreNothing() {
        var asked = 0
        val world = world(ColumnPos(0, 0))
        val feed = own(FeedRuntime(0, TOKEN, { asked++; world }))
        repeat(10) { feed.tick() }
        feed.sectionDirty(0, 0, 0)
        feed.columnLoaded(3, 3)
        feed.columnUnloaded(0, 0)
        assertEquals(0, asked)

        val stream = own(FeedStream(feed.port))
        val viewer = ViewerModel()
        stream.pump(viewer, tick = feed::tick) { viewer.snapshotDone != null }
        assertEquals(setOf(0), viewer.sections.keys.map { it.cx }.toSet())
        assertEquals(3, viewer.snapshotDone?.sections)
    }

    @Test
    fun aViewerThatStopsReadingIsDroppedAndNeverHoldsUpATick() {
        val world = world(ColumnPos(0, 0))
        world.entityList = List(20_000) { EntityRecord(it, 1, 0f, 0f, 0f, 0f, 0f) }
        val feed = feed(world)
        val socket = own(Socket().apply { receiveBufferSize = 4096; connect(java.net.InetSocketAddress("127.0.0.1", feed.port)) })
        socket.getOutputStream().write("GET /observe HTTP/1.1\r\nAuthorization: Bearer $TOKEN\r\n\r\n".toByteArray())
        var slowest = 0L
        var ticks = 0
        while (JsonParser.parseString(feed.statsJson()).asJsonObject["clients_dropped"].asInt == 0) {
            check(ticks++ < 5000) { "the viewer was never dropped" }
            val start = System.nanoTime()
            feed.tick()
            slowest = maxOf(slowest, System.nanoTime() - start)
            if (ticks < 50) Thread.sleep(2)
        }
        assertTrue(slowest < 2_000_000_000L, "a tick took ${slowest / 1e6} ms")
        feed.tick()
        assertEquals(false, JsonParser.parseString(feed.statsJson()).asJsonObject["connected"].asBoolean)
    }

    @Test
    fun aTickThatThrowsDropsTheViewerSoItCanReconnect() {
        val feed = own(FeedRuntime(0, TOKEN, { error("level not readable") }))
        val stream = own(FeedStream(feed.port))
        feed.tick()
        stream.awaitEnd()
        assertNotNull(feed.statsJson())
        assertEquals(1, JsonParser.parseString(feed.statsJson()).asJsonObject["clients_dropped"].asInt)
    }
}
