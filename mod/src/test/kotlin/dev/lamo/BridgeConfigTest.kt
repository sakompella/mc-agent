package dev.lamo

import com.google.gson.Gson
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import java.nio.file.Files
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class BridgeConfigTest {
    @Test
    fun aMissingConfigIsWrittenWithTheDefaults(@TempDir dir: Path) {
        val config = BridgeConfig.load(dir.resolve(BridgeConfig.FILE), Gson())
        assertEquals(listOf("127.0.0.1", "8766", "", "50"), listOf(config.bind, config.port.toString(), config.token, config.captureIntervalMs.toString()))
        assertTrue(Files.isRegularFile(dir.resolve("lamo.json")))
        val written = BridgeConfig.load(dir.resolve("lamo.json"), Gson())
        assertEquals(config.bind, written.bind)
        assertEquals(config.port, written.port)
        assertEquals(config.token, written.token)
        assertEquals(config.captureIntervalMs, written.captureIntervalMs)
    }
}
