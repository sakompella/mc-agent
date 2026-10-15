package dev.lamo.feed

import com.sun.net.httpserver.HttpServer
import dev.lamo.BridgeConfig
import dev.lamo.BridgeHttp
import dev.lamo.SourceAllowlist
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.concurrent.Executors

/** ADR-0027: the bridge's port serves none of the feed, and the feed's port does not take the bridge's token. */
class BridgeIsolationTest {
    private val loopback = InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))
    private val bridgeToken = "bridge-token"
    private val closeables = ArrayList<AutoCloseable>()

    @AfterEach
    fun close() = closeables.asReversed().forEach { it.close() }

    /** The bridge's real handler on an ephemeral port, wired the way Lamo does: one context on "/". */
    private fun bridge(token: String): Int {
        val server = HttpServer.create(InetSocketAddress(loopback, 0), 16)
        val port = server.address.port
        val config = BridgeConfig("127.0.0.1", loopback, port, token, 50, SourceAllowlist.parse(null))
        server.executor = Executors.newSingleThreadExecutor { Thread(it).apply { isDaemon = true } }
        server.createContext("/") { BridgeHttp.handle(it, config) }
        server.start()
        closeables.add(AutoCloseable { server.stop(0) })
        return port
    }

    private fun runningFeed(): FeedRuntime {
        val world = FakeFeedWorld().also { it.load(ColumnPos(0, 0)) { SectionContent.Blocks("", IntArray(SECTION_BLOCKS) { 1 }) } }
        return FeedRuntime(0, TOKEN, { world }).also(closeables::add)
    }

    @Test
    fun theBridgeServesNoFeedPathWithOrWithoutTheFeedsToken() {
        val feed = runningFeed()
        val stream = FeedStream(feed.port).also(closeables::add)
        val viewer = ViewerModel()
        stream.pump(viewer, tick = feed::tick) { viewer.snapshotDone != null }

        for (token in listOf("", bridgeToken)) {
            val bridgePort = bridge(token)
            for (path in listOf("/observe", "/feed-stats", "/observe?after=0", "/feed")) {
                val auth = if (token.isEmpty()) bearer(TOKEN) else bearer(bridgeToken)
                val response = request(bridgePort, path, auth)
                assertEquals(404, response.statusCode(), "$path on a bridge with token '$token'")
                assertEquals("""{"error":"Not found"}""", response.body())
                assertEquals("application/json", response.headers().firstValue("Content-Type").orElse(""))
                assertFalse(response.headers().firstValue("Transfer-Encoding").isPresent)
            }
            if (token.isNotEmpty()) assertEquals(401, request(bridgePort, "/observe", bearer(TOKEN)).statusCode())
        }
    }

    @Test
    fun theFeedDoesNotTakeTheBridgesToken() {
        val feed = runningFeed()
        assertEquals(401, request(feed.port, "/observe", bearer(bridgeToken)).statusCode())
        assertEquals(401, request(feed.port, "/feed-stats", bearer(bridgeToken)).statusCode())
    }

    @Test
    fun theFeedAndTheBridgeListenOnDifferentPorts() {
        assertTrue(runningFeed().port != bridge(""))
    }

    @Test
    fun theBridgeHandlerDoesNotReferenceTheFeedPackage() {
        val classes = listOf(BridgeHttp::class.java) + BridgeHttp::class.java.declaredClasses
        for (type in classes) {
            val bytes = type.getResourceAsStream("/" + type.name.replace('.', '/') + ".class")!!.use { it.readAllBytes() }
            assertFalse(String(bytes, Charsets.ISO_8859_1).contains("dev/lamo/feed"), "${type.name} mentions dev/lamo/feed")
        }
    }
}
