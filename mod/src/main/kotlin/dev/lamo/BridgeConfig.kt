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
) {
    /** The config file as written. Gson fills it through the no-argument constructor, so missing keys keep these defaults. */
    private class Stored {
        var bind: String? = "127.0.0.1"
        var port: Int = 8766
        var token: String? = ""
        @SerializedName("capture_interval_ms") var captureIntervalMs: Long = 50
        var allow: List<String>? = null
        @SerializedName("token_file") var tokenFile: String? = ""
    }

    companion object {
        private const val FILE = "lamo.json"
        private const val LEGACY_FILE = "clef-bridge.json"

        /** The config file in [dir]. Instances set up before the rename hold the legacy file: move it once, so it is read once. */
        fun locate(dir: Path, warn: (String) -> Unit): Path {
            val path = dir.resolve(FILE)
            val legacy = dir.resolve(LEGACY_FILE)
            if (Files.exists(legacy)) {
                if (Files.exists(path)) {
                    warn("Ignoring $legacy: $path exists. Delete the old file.")
                } else {
                    Files.move(legacy, path)
                    warn("Moved $legacy to $path (clef-bridge was renamed to lamo)")
                }
            }
            return path
        }

        /** Reads [path], or writes the defaults there first. Throws on any invalid setting. */
        fun load(path: Path, json: Gson): BridgeConfig {
            val stored = if (Files.exists(path)) {
                json.fromJson(Files.readString(path), Stored::class.java)
            } else {
                Stored().also {
                    Files.createDirectories(path.parent)
                    Files.writeString(path, json.toJson(it))
                }
            }
            requireNotNull(stored) { "Invalid bridge config" }
            val tokenFile = stored.tokenFile
            val token = if (!tokenFile.isNullOrBlank() && stored.token.isNullOrBlank()) Files.readString(Path.of(tokenFile)).trim() else stored.token.orEmpty()
            val bind = stored.bind
            require(bind != null && stored.port in 1..65535 && stored.captureIntervalMs in 10..60000) { "Invalid bridge config" }
            val bindAddress = InetAddress.getByName(bind)
            require(bindAddress.isLoopbackAddress || token.isNotBlank()) { "Non-loopback bind requires token" }
            return BridgeConfig(bind, bindAddress, stored.port, token, stored.captureIntervalMs, SourceAllowlist.parse(stored.allow))
        }
    }
}
