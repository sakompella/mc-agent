package dev.lamo.feed

import dev.hegel.Generators.booleans
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

class FeedConfigTest {
    private val home = Path.of("/home/someone")

    private fun parse(text: String, bridgePort: Int = 8766) = FeedConfig.parse(text, bridgePort, home)

    private fun accepted(text: String, bridgePort: Int = 8766) = runCatching { parse(text, bridgePort) }.isSuccess

    @Test
    fun aPortAloneIsValidAndTheTokenFileDefaultsUnderHome() {
        val config = parse("""{"port": 8767}""")
        assertEquals(8767, config.port)
        assertEquals(home.resolve(".local/state/lamo/viewer-feed-token"), config.tokenFile)
    }

    @Test
    fun aTokenFileIsTakenAsGiven() {
        assertEquals(Path.of("/var/run/feed-token"), parse("""{"port": 9000, "token_file": "/var/run/feed-token"}""").tokenFile)
    }

    @Test
    fun aMissingPortIsRefused() {
        assertFalse(accepted("{}"))
        assertFalse(accepted("""{"token_file": "/x"}"""))
    }

    @Test
    fun aRelativeTokenPathIsRefused() {
        assertFalse(accepted("""{"port": 8767, "token_file": "feed-token"}"""))
    }

    @HegelTest
    fun aPortIsValidExactlyWhenItIsInRangeAndNotTheBridges(tc: TestCase) {
        val bridge = tc.draw(integers().min(1).max(65535))
        val port = if (tc.draw(booleans())) bridge else tc.draw(integers().min(-1).max(65537))
        val outcome = runCatching { parse("""{"port": $port}""", bridge) }
        assertEquals(port in 1..65535 && port != bridge, outcome.isSuccess, "port $port, bridge $bridge")
        outcome.onSuccess { assertEquals(port, it.port) }
    }

    @Test
    fun loadFindsNothingWhileTheFileIsAbsentAndCreatesNothing(@TempDir dir: Path) {
        assertNull(FeedConfig.load(dir, 8766, home))
        assertEquals(0, Files.list(dir).use { it.count() })
    }

    @Test
    fun loadReadsTheFileInTheConfigDirectory(@TempDir dir: Path) {
        Files.writeString(dir.resolve(FeedConfig.FILE), """{"port": 8800}""")
        assertEquals(8800, FeedConfig.load(dir, 8766, home)?.port)
    }

    @Test
    fun aTokenFileIsOwnerOnlyEvenWhenItExistedWithMoreRights(@TempDir dir: Path) {
        val path = dir.resolve("deep/er/token")
        TokenFile.write(path, "abc")
        assertEquals(PosixFilePermissions.fromString("rw-------"), Files.getPosixFilePermissions(path))
        Files.setPosixFilePermissions(path, PosixFilePermissions.fromString("rw-r--r--"))
        TokenFile.write(path, "def")
        assertEquals(PosixFilePermissions.fromString("rw-------"), Files.getPosixFilePermissions(path))
        assertEquals("def", Files.readString(path))
    }

    @Test
    fun everyTokenIsNew() {
        assertNotEquals(TokenFile.generate(), TokenFile.generate())
    }
}
