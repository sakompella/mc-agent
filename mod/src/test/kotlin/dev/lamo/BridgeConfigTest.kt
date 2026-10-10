package dev.lamo

import com.google.gson.Gson
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path

class BridgeConfigTest {
    private val warnings = mutableListOf<String>()

    @Test
    fun aLegacyConfigIsMovedOnceAndLoaded(@TempDir dir: Path) {
        Files.writeString(dir.resolve("clef-bridge.json"), """{"port":8767,"capture_interval_ms":100}""")
        val path = BridgeConfig.locate(dir, warnings::add)
        assertEquals(dir.resolve("lamo.json"), path)
        assertFalse(Files.exists(dir.resolve("clef-bridge.json")))
        assertEquals(1, warnings.size)
        val config = BridgeConfig.load(path, Gson())
        assertEquals(8767, config.port)
        assertEquals(100, config.captureIntervalMs)
        BridgeConfig.locate(dir, warnings::add)
        assertEquals(1, warnings.size)
    }

    @Test
    fun aLegacyConfigNextToTheNewOneIsIgnored(@TempDir dir: Path) {
        Files.writeString(dir.resolve("clef-bridge.json"), """{"port":8767}""")
        Files.writeString(dir.resolve("lamo.json"), """{"port":8768}""")
        assertEquals(8768, BridgeConfig.load(BridgeConfig.locate(dir, warnings::add), Gson()).port)
        assertTrue(Files.exists(dir.resolve("clef-bridge.json")))
        assertEquals(1, warnings.size)
    }

    @Test
    fun aMissingConfigIsWrittenWithTheDefaults(@TempDir dir: Path) {
        val config = BridgeConfig.load(BridgeConfig.locate(dir, warnings::add), Gson())
        assertEquals(listOf("127.0.0.1", "8766", "", "50"), listOf(config.bind, config.port.toString(), config.token, config.captureIntervalMs.toString()))
        assertEquals("""{"bind":"127.0.0.1","port":8766,"token":"","capture_interval_ms":50,"token_file":""}""", Files.readString(dir.resolve("lamo.json")))
        assertTrue(warnings.isEmpty())
    }
}
