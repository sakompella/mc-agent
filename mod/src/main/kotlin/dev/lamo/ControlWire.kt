package dev.lamo

import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.StringReader

internal object ControlWire {
    sealed interface InputBody {
        data class Legacy(val input: InputRequest) : InputBody
        data class Command(val command: ControlCommand) : InputBody
    }
    private val commandFields = setOf("session", "generation", "sequence", "commandId", "deadlineMs", "input")

    fun input(body: String): InputBody = read(body) { reader ->
        require(reader.peek() == JsonToken.BEGIN_OBJECT) { "body must be a JSON object" }
        reader.beginObject()
        val first = if (reader.hasNext()) reader.nextName() else null
        if (first !in commandFields) {
            require(body.length <= InputRequest.MAX_BODY_CHARS) { "body longer than ${InputRequest.MAX_BODY_CHARS} chars" }
            InputBody.Legacy(InputRequest.readFields(reader, first))
        } else {
            val parsed = readFields(reader, commandFields, first)
            val f = parsed.fields
            InputBody.Command(ControlCommand(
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
    fun fields(body: String, allowed: Set<String>): Body = read(body) { reader ->
        require(reader.peek() == JsonToken.BEGIN_OBJECT) { "body must be an object" }
        reader.beginObject()
        readFields(reader, allowed)
    }

    private fun readFields(reader: JsonReader, allowed: Set<String>, firstField: String? = null): Body {
        val out = linkedMapOf<String, String>()
        var input: InputRequest? = null
        var nextField = firstField
        while (nextField != null || reader.hasNext()) {
            val name = nextField ?: reader.nextName()
            nextField = null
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
        return Body(out, input)
    }

    private fun <T> read(body: String, parse: (JsonReader) -> T): T {
        try {
            JsonReader(StringReader(body)).use { reader ->
                reader.strictness = Strictness.STRICT
                val result = parse(reader)
                require(reader.peek() == JsonToken.END_DOCUMENT) { "trailing content after JSON object" }
                return result
            }
        } catch (e: java.io.IOException) {
            throw IllegalArgumentException("invalid JSON: ${e.message}", e)
        } catch (e: IllegalStateException) {
            throw IllegalArgumentException("invalid JSON: ${e.message}", e)
        } catch (e: NumberFormatException) {
            throw IllegalArgumentException("invalid JSON: ${e.message}", e)
        }
    }
}
