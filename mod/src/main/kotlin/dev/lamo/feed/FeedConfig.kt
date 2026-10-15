package dev.lamo.feed

import com.google.gson.Gson
import com.google.gson.annotations.SerializedName
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.security.SecureRandom

/**
 * The viewer feed's settings. The feed is on only while `config/lamo-viewer-feed.json` exists; the mod never creates that file.
 * `{"port": 8767, "token_file": "/abs/path"}`: `port` is required, `token_file` is optional.
 */
internal class FeedConfig(val port: Int, val tokenFile: Path) {
    companion object {
        const val FILE = "lamo-viewer-feed.json"
        const val DEFAULT_BRIDGE_PORT = 8766

        fun defaultTokenFile(home: Path): Path = home.resolve(".local/state/lamo/viewer-feed-token")

        /** The config in [dir], or null while the file is absent. Throws on anything but a valid config. */
        fun load(dir: Path, bridgePort: Int, home: Path): FeedConfig? {
            val file = dir.resolve(FILE)
            return if (Files.exists(file)) parse(Files.readString(file), bridgePort, home) else null
        }

        /** Throws on anything but a valid config. */
        fun parse(text: String, bridgePort: Int, home: Path): FeedConfig {
            val stored = requireNotNull(Gson().fromJson(text, Stored::class.java)) { "Invalid viewer feed config" }
            val port = requireNotNull(stored.port) { "port is required" }
            require(port in 1..65535 && port != bridgePort) { "port must be in 1..65535 and not the bridge's port" }
            val tokenFile = stored.tokenFile?.let(Path::of) ?: defaultTokenFile(home)
            require(tokenFile.isAbsolute) { "token_file must be an absolute path" }
            return FeedConfig(port, tokenFile)
        }
    }

    private class Stored(val port: Int?, @SerializedName("token_file") val tokenFile: String?)
}

internal object TokenFile {
    private val OWNER_ONLY = PosixFilePermissions.fromString("rw-------")

    /** A random token: 32 bytes as hex. */
    fun generate(random: SecureRandom = SecureRandom()): String = ByteArray(32).also(random::nextBytes).joinToString("") { "%02x".format(it) }

    /** Writes [token] to [path], readable by its owner only from before the token is written. */
    fun write(path: Path, token: String) {
        Files.createDirectories(path.toAbsolutePath().parent)
        if (Files.exists(path)) Files.setPosixFilePermissions(path, OWNER_ONLY) else Files.createFile(path, PosixFilePermissions.asFileAttribute(OWNER_ONLY))
        Files.writeString(path, token)
    }
}
