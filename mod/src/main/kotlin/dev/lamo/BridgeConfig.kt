package dev.lamo

import com.google.gson.Gson
import com.google.gson.annotations.SerializedName
import java.net.InetAddress
import java.nio.file.Files
import java.nio.file.Path

/** A checked bridge config. The token is empty when none is set. */
internal class BridgeConfig(
    val bind: String,
    val bindAddress: InetAddress,
    val port: Int,
    val token: String,
    val captureIntervalMs: Long,
    val allowlist: SourceAllowlist,
    /** Null draws a frame on every loop cycle. */
    val renderOnDemand: RenderOnDemand? = RenderOnDemand(DEFAULT_LOOP_FPS, DEFAULT_BASELINE_FPS),
) {
    /** The config file as written. Gson fills it through the no-argument constructor, so missing keys keep these defaults. */
    private class Stored {
        var bind: String? = "127.0.0.1"
        var port: Int = 8766
        var token: String? = ""
        @SerializedName("capture_interval_ms") var captureIntervalMs: Long = 50
        var allow: List<String>? = null
        @SerializedName("token_file") var tokenFile: String? = ""
        @SerializedName("render_on_demand") var renderOnDemand: StoredDemand? = StoredDemand()
    }

    private class StoredDemand {
        @SerializedName("loop_fps") var loopFps: Int = DEFAULT_LOOP_FPS
        @SerializedName("baseline_fps") var baselineFps: Int = DEFAULT_BASELINE_FPS
    }

    companion object {
        const val FILE = "lamo.json"
        const val DEFAULT_LOOP_FPS = 120
        const val DEFAULT_BASELINE_FPS = 5

        /** Reads [path], or writes the defaults there first. Throws on any invalid setting. */
        fun load(path: Path, json: Gson): BridgeConfig {
            val stored =
                if (Files.exists(path)) {
                    json.fromJson(Files.readString(path), Stored::class.java)
                } else {
                    Stored().also { created ->
                        Files.createDirectories(path.parent)
                        Files.writeString(path, json.toJson(created))
                    }
                }
            requireNotNull(stored) { "Invalid bridge config" }
            val tokenFile = stored.tokenFile
            val token = if (!tokenFile.isNullOrBlank() && stored.token.isNullOrBlank()) Files.readString(Path.of(tokenFile)).trim() else stored.token.orEmpty()
            val bind = stored.bind
            require(bind != null && stored.port in 1..65_535 && stored.captureIntervalMs in 10..60_000) { "Invalid bridge config" }
            val bindAddress = InetAddress.getByName(bind)
            require(bindAddress.isLoopbackAddress || token.isNotBlank()) { "Non-loopback bind requires token" }
            val demand = stored.renderOnDemand?.let { RenderOnDemand(it.loopFps, it.baselineFps) }
            return BridgeConfig(bind, bindAddress, stored.port, token, stored.captureIntervalMs, SourceAllowlist.parse(stored.allow), demand)
        }
    }
}
