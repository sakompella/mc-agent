package dev.lamo

import com.google.gson.Gson
import java.nio.file.Files
import java.nio.file.Path
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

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
        assertEquals(RenderOnDemand(120, 5), written.renderOnDemand)
    }

    @Test
    fun renderOnDemandIsOnUnlessSetToNull(@TempDir dir: Path) {
        fun load(json: String) = BridgeConfig.load(dir.resolve(BridgeConfig.FILE).also { Files.writeString(it, json) }, Gson()).renderOnDemand
        assertEquals(RenderOnDemand(120, 5), load("{}"))
        assertEquals(RenderOnDemand(120, 2), load("""{"render_on_demand": {"baseline_fps": 2}}"""))
        assertNull(load("""{"render_on_demand": null}"""))
        assertThrows(IllegalArgumentException::class.java) { load("""{"render_on_demand": {"loop_fps": 120, "baseline_fps": 0}}""") }
    }
}
