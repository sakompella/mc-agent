package dev.lamo

import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.IOException
import java.io.StringReader

/**
 * A validated `POST /chat` body: `{"id": ..., "text": ...}` and nothing else. The id names the request, so a repeat of it is the same send. The text is at most
 * [MAX_TEXT] characters, the game's own chat limit, which is lower than the agent's 500; it is not blank and holds no character the game does not let a player
 * type (the server disconnects a client that sends one).
 */
data class ChatRequest(val id: String, val text: String) {
    init {
        require(ID.matches(id)) { "id must be 1 to 64 letters, digits or _ . : -" }
        require(text.isNotBlank()) { "text is blank" }
        require(text.length <= MAX_TEXT) { "text is longer than $MAX_TEXT characters" }
        require(text.all(::allowed)) { "text holds a character the game does not allow in chat" }
    }

    companion object {
        const val MAX_TEXT = 256
        private const val MAX_BODY_CHARS = 2048
        private val ID = Regex("[A-Za-z0-9_.:-]{1,64}")

        /** The characters a player can type into chat: not the section sign, not a control character, not DEL. */
        fun allowed(c: Char): Boolean = c != '\u00a7' && c >= ' ' && c != '\u007f'

        /** Throws IllegalArgumentException for anything but one valid JSON object with a string `id` and a string `text`. */
        fun parse(body: String): ChatRequest {
            require(body.length <= MAX_BODY_CHARS) { "body longer than $MAX_BODY_CHARS chars" }
            try {
                JsonReader(StringReader(body)).use { reader ->
                    reader.strictness = Strictness.STRICT
                    require(reader.peek() == JsonToken.BEGIN_OBJECT) { "body must be a JSON object" }
                    val fields = HashMap<String, String>()
                    reader.beginObject()
                    while (reader.hasNext()) {
                        val name = reader.nextName()
                        require(name == "id" || name == "text") { "unknown field: $name" }
                        require(reader.peek() == JsonToken.STRING) { "$name must be a string" }
                        require(fields.put(name, reader.nextString()) == null) { "duplicate field: $name" }
                    }
                    reader.endObject()
                    require(reader.peek() == JsonToken.END_DOCUMENT) { "trailing content after JSON object" }
                    return ChatRequest(
                        requireNotNull(fields["id"]) { "id is missing" },
                        requireNotNull(fields["text"]) { "text is missing" },
                    )
                }
            } catch (e: IOException) {
                throw IllegalArgumentException("invalid JSON: ${e.message}", e)
            } catch (e: IllegalStateException) {
                throw IllegalArgumentException("invalid JSON: ${e.message}", e)
            }
        }
    }
}

/**
 * The vanilla whisper command, `/msg NAME TEXT` (or `/tell`, `/w`), which a player may use without operator rights. It is the only command the bridge sends:
 * any other text, a slash included, goes out as the chat message it is, so the agent cannot run a command the server's rules would let this player run.
 */
object WhisperCommand {
    private val SHAPE = Regex("/(msg|tell|w) [A-Za-z0-9_]{1,16} \\S.*")

    fun matches(text: String): Boolean = SHAPE.matches(text)
}

/** The send could not be made now (no world, or the client thread did not answer in time). Nothing was sent, and a retry may succeed. */
class ChatUnavailable(val status: Int, message: String) : RuntimeException(message)

/**
 * Sends chat once per request id. A request whose id was already sent in this boot sends nothing and reports `duplicate`. A send that throws is not remembered,
 * so its retry sends. [transmit] puts the text into the client's connection; it may throw [ChatUnavailable]. The newest [capacity] ids are remembered.
 */
class ChatSends(private val transmit: (String) -> Unit, private val capacity: Int = DEFAULT_CAPACITY) {
    private val sent = LinkedHashSet<String>()

    /** Whether the request was a repeat of one already sent. */
    @Synchronized
    fun send(request: ChatRequest): Boolean {
        if (request.id in sent) return true
        transmit(request.text)
        sent.add(request.id)
        if (sent.size > capacity) sent.remove(sent.first())
        return false
    }

    companion object {
        const val DEFAULT_CAPACITY = 512
    }
}
