package dev.lamo.feed

import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.net.ServerSocket
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

class ViewerFeedStartTest {
    private val started = ArrayList<FeedRuntime>()
    private var opened = 0

    @AfterEach
    fun stop() {
        ViewerFeed.stop()
        started.forEach(FeedRuntime::close)
    }

    private fun start(configDir: Path, home: Path, bridgePort: Int = 8766): FeedRuntime? =
        ViewerFeed.start(configDir, bridgePort, home) { _, token ->
            opened++
            FeedRuntime(0, token, { null }).also(started::add)
        }

    private fun everythingUnder(dir: Path): List<String> = Files.walk(dir).use { it.map { p -> dir.relativize(p).toString() }.filter(String::isNotEmpty).sorted().toList() }

    @Test
    fun withNoConfigFileNothingStartsAndNothingIsCreated(@TempDir configDir: Path, @TempDir home: Path) {
        assertNull(start(configDir, home))
        assertEquals(0, opened)
        assertEquals(emptyList<String>(), everythingUnder(configDir))
        assertEquals(emptyList<String>(), everythingUnder(home))
        ViewerFeed.tick()
        ViewerFeed.sectionDirty(0, 0, 0)
        ViewerFeed.columnLoaded(0, 0)
        ViewerFeed.columnUnloaded(0, 0)
    }

    @Test
    fun aBadConfigLeavesTheFeedOffAndWritesNoToken(@TempDir configDir: Path, @TempDir home: Path) {
        for (text in listOf("{}", """{"port": 8766}""", """{"port": 9000, "extra": 1}""", """{"port": 9000, "token_file": "relative"}""", "nonsense")) {
            Files.writeString(configDir.resolve(FeedConfig.FILE), text)
            assertNull(start(configDir, home), text)
        }
        assertEquals(0, opened)
        assertEquals(emptyList<String>(), everythingUnder(home))
    }

    @Test
    fun aValidConfigStartsTheFeedAndWritesAFreshOwnerOnlyTokenThatTheListenerAccepts(@TempDir configDir: Path, @TempDir home: Path) {
        val tokenFile = home.resolve("tokens/feed")
        Files.writeString(configDir.resolve(FeedConfig.FILE), """{"port": 9000, "token_file": "$tokenFile"}""")
        val first = checkNotNull(start(configDir, home))
        val firstToken = Files.readString(tokenFile)
        assertEquals(PosixFilePermissions.fromString("rw-------"), Files.getPosixFilePermissions(tokenFile))
        assertEquals(200, request(first.port, "/feed-stats", bearer(firstToken)).statusCode())

        val second = checkNotNull(start(configDir, home))
        val secondToken = Files.readString(tokenFile)
        assertNotEquals(firstToken, secondToken)
        assertEquals(200, request(second.port, "/feed-stats", bearer(secondToken)).statusCode())
        assertEquals(401, request(second.port, "/feed-stats", bearer(firstToken)).statusCode())
        assertEquals(2, opened)
    }

    @Test
    fun aPortThatWillNotBindLeavesTheFeedOffAndWritesNoToken(@TempDir configDir: Path, @TempDir home: Path) {
        ServerSocket(0, 1, java.net.InetAddress.getByAddress(byteArrayOf(127, 0, 0, 1))).use { taken ->
            val tokenFile = home.resolve("token")
            Files.writeString(configDir.resolve(FeedConfig.FILE), """{"port": ${taken.localPort}, "token_file": "$tokenFile"}""")
            assertNull(ViewerFeed.start(configDir, 8766, home))
            assertFalse(Files.exists(tokenFile))
            assertTrue(everythingUnder(home).isEmpty())
        }
    }

    @Test
    fun theBridgesPortIsPassedToTheConfigCheck(@TempDir configDir: Path, @TempDir home: Path) {
        Files.writeString(configDir.resolve(FeedConfig.FILE), """{"port": 9100}""")
        assertNull(start(configDir, home, bridgePort = 9100))
        assertNotNull(start(configDir, home, bridgePort = 8766))
    }
}
