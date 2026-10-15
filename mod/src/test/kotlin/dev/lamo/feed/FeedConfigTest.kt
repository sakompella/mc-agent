package dev.lamo.feed

import dev.hegel.Generators.integers
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions

class FeedConfigTest {
    private val home = Path.of("/home/someone")

    private fun parse(text: String, bridgePort: Int = 8766) = FeedConfig.parse(text, bridgePort, home)

    private fun rejects(text: String, bridgePort: Int = 8766): String =
        assertThrows<IllegalArgumentException>(text) { parse(text, bridgePort) }.message.orEmpty()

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
        assertTrue(rejects("{}").contains("port"))
        assertTrue(rejects("""{"token_file": "/x"}""").contains("port"))
    }

    @Test
    fun theBridgesPortIsRefused() {
        assertTrue(rejects("""{"port": 8766}""").contains("bridge"))
        assertTrue(rejects("""{"port": 9100}""", bridgePort = 9100).contains("bridge"))
        assertEquals(8766, parse("""{"port": 8766}""", bridgePort = 9100).port)
    }

    @Test
    fun unknownKeysAreRefused() {
        assertTrue(rejects("""{"port": 8767, "bind": "0.0.0.0"}""").contains("bind"))
    }

    @Test
    fun aRelativeTokenPathIsRefused() {
        assertTrue(rejects("""{"port": 8767, "token_file": "feed-token"}""").contains("absolute"))
    }

    @Test
    fun portsAndPathsOfTheWrongTypeAreRefused() {
        for (text in listOf(
            """{"port": "8767"}""", """{"port": 8767.5}""", """{"port": null}""", """{"port": [8767]}""", """{"port": 0}""", """{"port": 65536}""",
            """{"port": 8767, "token_file": 5}""", """{"port": 8767, "token_file": null}""", "[]", "null", "8767", "", "{",
        )) rejects(text)
    }

    @HegelTest
    fun aPortIsValidExactlyWhenItIsInRangeAndNotTheBridges(tc: TestCase) {
        val port = tc.draw(integers())
        val bridge = tc.draw(integers().min(1).max(65535))
        val valid = port in 1..65535 && port != bridge
        val outcome = runCatching { parse("""{"port": $port}""", bridge) }
        assertEquals(valid, outcome.isSuccess, "port $port, bridge $bridge")
        outcome.onSuccess { assertEquals(port, it.port) }
        outcome.onFailure { assertTrue(it is IllegalArgumentException) }
    }

    @HegelTest
    fun anyTextIsAcceptedOrRefusedWithIllegalArgument(tc: TestCase) {
        val text = tc.draw(text())
        runCatching { parse(text) }.onFailure { assertTrue(it is IllegalArgumentException, it.toString()) }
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
    fun tokensAre64HexCharactersAndDiffer() {
        val a = TokenFile.generate()
        val b = TokenFile.generate()
        assertTrue(Regex("[0-9a-f]{64}").matches(a))
        assertNotEquals(a, b)
    }
}
