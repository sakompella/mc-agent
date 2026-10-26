package dev.lamo

import com.google.gson.Gson
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path

class BridgeConfigTest {
    @Test
    fun aMissingConfigIsWrittenWithTheDefaults(@TempDir dir: Path) {
        val config = BridgeConfig.load(dir.resolve(BridgeConfig.FILE), Gson())
        assertEquals(listOf("127.0.0.1", "8766", "", "50"), listOf(config.bind, config.port.toString(), config.token, config.captureIntervalMs.toString()))
        assertEquals("""{"bind":"127.0.0.1","port":8766,"token":"","capture_interval_ms":50,"token_file":""}""", Files.readString(dir.resolve("lamo.json")))
    }
}
