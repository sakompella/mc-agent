package dev.lamo

import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.StringReader

internal object ControlWire {
    data class InputBody(val command: ControlCommand? = null, val legacy: InputRequest? = null)

    fun input(body: String): InputBody {
        try {
            return InputBody(legacy = InputRequest.parse(body))
        } catch (_: IllegalArgumentException) {
            val parsed = fields(body, setOf("session", "generation", "sequence", "commandId", "deadlineMs", "input"))
            val f = parsed.fields
            return InputBody(command = ControlCommand(
                requireNotNull(f["session"]) { "session is missing" },
                requireNotNull(f["generation"]) { "generation is missing" }.toLong(),
                requireNotNull(f["sequence"]) { "sequence is missing" }.toLong(),
                requireNotNull(f["commandId"]) { "commandId is missing" },
                requireNotNull(f["deadlineMs"]) { "deadlineMs is missing" }.toLong(),
                requireNotNull(parsed.input) { "input is missing" },
            ))
        }
    }

    data class Body(val fields: Map<String, String>, val input: InputRequest?)
    fun fields(body: String, allowed: Set<String>): Body {
        try {
            JsonReader(StringReader(body)).use { reader ->
                reader.strictness = Strictness.STRICT
                require(reader.peek() == JsonToken.BEGIN_OBJECT) { "body must be an object" }
                val out = linkedMapOf<String, String>()
                var input: InputRequest? = null
                reader.beginObject()
                while (reader.hasNext()) {
                    val name = reader.nextName()
                    require(name in allowed && name !in out) { "unknown or duplicate field: $name" }
                    if (name == "input") {
                        input = InputRequest.readObject(reader)
                        out[name] = ""
                    } else if (name in setOf("generation", "sequence", "deadlineMs", "leaseMs")) {
                        require(reader.peek() == JsonToken.NUMBER) { "$name must be an integer" }
                        val text = reader.nextString()
                        require(Regex("0|[1-9][0-9]*").matches(text)) { "$name must be a nonnegative integer" }
                        out[name] = text.toLong().toString()
                    } else {
                        require(reader.peek() == JsonToken.STRING) { "$name must be a string" }
                        out[name] = reader.nextString().also { require(it.isNotEmpty() && it.length <= 256) { "$name is empty or too long" } }
                    }
                }
                reader.endObject()
                require(reader.peek() == JsonToken.END_DOCUMENT) { "trailing content" }
                return Body(out, input)
            }
        } catch (e: java.io.IOException) {
            throw IllegalArgumentException("invalid JSON", e)
        } catch (e: IllegalStateException) {
            throw IllegalArgumentException("invalid JSON", e)
        }
    }
}
