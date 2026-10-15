package dev.lamo.feed

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParseException
import com.google.gson.JsonParser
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
        private val KEYS = setOf("port", "token_file")

        fun defaultTokenFile(home: Path): Path = home.resolve(".local/state/lamo/viewer-feed-token")

        /** The config in [dir], or null while the file is absent. Throws on anything but a valid config. */
        fun load(dir: Path, bridgePort: Int, home: Path): FeedConfig? {
            val file = dir.resolve(FILE)
            return if (Files.exists(file)) parse(Files.readString(file), bridgePort, home) else null
        }

        /** Throws [IllegalArgumentException] on anything but a valid config. */
        fun parse(text: String, bridgePort: Int, home: Path): FeedConfig {
            val json: JsonObject = try {
                JsonParser.parseString(text).takeIf(JsonElement::isJsonObject)?.asJsonObject
            } catch (e: JsonParseException) {
                null
            } ?: throw IllegalArgumentException("Expected a JSON object")
            val unknown = json.keySet() - KEYS
            require(unknown.isEmpty()) { "Unknown keys: ${unknown.sorted()}" }
            val port = json.get("port")?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }
                ?.let { runCatching { it.asBigDecimal.intValueExact() }.getOrNull() }
            require(port != null && port in 1..65535) { "port must be an integer in 1..65535" }
            require(port != bridgePort) { "port $port is the bridge's port" }
            val file = json.get("token_file")
            val tokenFile = when {
                file == null -> defaultTokenFile(home)
                file.isJsonPrimitive && file.asJsonPrimitive.isString -> Path.of(file.asString)
                else -> throw IllegalArgumentException("token_file must be a string")
            }
            require(tokenFile.isAbsolute) { "token_file must be an absolute path" }
            return FeedConfig(port, tokenFile)
        }
    }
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
