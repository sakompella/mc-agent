package dev.clef.bridge

import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import java.io.IOException
import java.io.StringReader

/**
 * A validated input request.
 *
 * JSON body: an object with optional fields `hold`, `release`, `tap` (arrays of [Action] names),
 * `release_all` (boolean) and `look`, an object with optional finite numbers `yaw_deg` and
 * `pitch_deg` (missing means 0). `hold_ms` is an optional integer 1..[MAX_HOLD_MS]: the keys in
 * `hold` are released that long after the request is applied (missing means held until released).
 * Unknown or duplicate fields, in the body or in `look`, are rejected.
 */
data class InputRequest(
    val hold: List<Action> = emptyList(),
    val release: List<Action> = emptyList(),
    val tap: List<Action> = emptyList(),
    val releaseAll: Boolean = false,
    val yawDeg: Double = 0.0,
    val pitchDeg: Double = 0.0,
    /** 0 means no expiry. */
    val holdMs: Long = 0,
) {
    init {
        require(holdMs in 0..MAX_HOLD_MS) { "holdMs must be 0..$MAX_HOLD_MS" }
        for ((field, names) in listOf("hold" to hold, "release" to release, "tap" to tap)) {
            require(names.size <= MAX_NAMES_PER_LIST) { "$field has more than $MAX_NAMES_PER_LIST entries" }
        }
        require(yawDeg.isFinite()) { "yawDeg must be finite" }
        require(pitchDeg.isFinite()) { "pitchDeg must be finite" }
    }

    companion object {
        const val MAX_BODY_CHARS = 4096
        const val MAX_NAMES_PER_LIST = 32
        const val MAX_HOLD_MS = 5000L

        /** Throws IllegalArgumentException for anything but one valid JSON object. */
        fun parse(body: String): InputRequest {
            require(body.length <= MAX_BODY_CHARS) { "body longer than $MAX_BODY_CHARS chars" }
            try {
                JsonReader(StringReader(body)).use { reader ->
                    reader.strictness = Strictness.STRICT
                    val request = readObject(reader)
                    require(reader.peek() == JsonToken.END_DOCUMENT) { "trailing content after JSON object" }
                    return request
                }
            } catch (e: IOException) {
                throw invalidJson(e)
            } catch (e: IllegalStateException) {
                throw invalidJson(e)
            } catch (e: NumberFormatException) {
                throw invalidJson(e)
            }
        }

        private fun invalidJson(cause: Exception) = IllegalArgumentException("invalid JSON: ${cause.message}", cause)

        private fun readObject(reader: JsonReader): InputRequest {
            require(reader.peek() == JsonToken.BEGIN_OBJECT) { "body must be a JSON object" }
            var hold = emptyList<String>()
            var release = emptyList<String>()
            var tap = emptyList<String>()
            var releaseAll = false
            var look = 0.0 to 0.0
            var holdMs = 0L
            val seen = HashSet<String>()
            reader.beginObject()
            while (reader.hasNext()) {
                val field = reader.nextName()
                require(seen.add(field)) { "duplicate field: $field" }
                when (field) {
                    "hold" -> hold = readNames(reader, field)
                    "release" -> release = readNames(reader, field)
                    "tap" -> tap = readNames(reader, field)
                    "release_all" -> {
                        require(reader.peek() == JsonToken.BOOLEAN) { "release_all must be a boolean" }
                        releaseAll = reader.nextBoolean()
                    }
                    "look" -> look = readLook(reader)
                    "hold_ms" -> {
                        require(reader.peek() == JsonToken.NUMBER) { "hold_ms must be an integer" }
                        holdMs = reader.nextLong()
                        require(holdMs in 1..MAX_HOLD_MS) { "hold_ms must be 1..$MAX_HOLD_MS" }
                    }
                    else -> throw IllegalArgumentException("unknown field: $field")
                }
            }
            reader.endObject()
            // Names are checked after the whole object is read: a syntax or field fault anywhere wins.
            return InputRequest(
                actions("hold", hold), actions("release", release), actions("tap", tap),
                releaseAll, look.first, look.second, holdMs,
            )
        }

        private fun actions(field: String, names: List<String>): List<Action> =
            names.map { Action.fromWire(it) ?: throw IllegalArgumentException("unknown input name in $field: $it") }

        private fun readLook(reader: JsonReader): Pair<Double, Double> {
            require(reader.peek() == JsonToken.BEGIN_OBJECT) { "look must be an object" }
            var yaw = 0.0
            var pitch = 0.0
            val seen = HashSet<String>()
            reader.beginObject()
            while (reader.hasNext()) {
                val field = reader.nextName()
                require(seen.add(field)) { "duplicate look field: $field" }
                require(field == "yaw_deg" || field == "pitch_deg") { "unknown look field: $field" }
                require(reader.peek() == JsonToken.NUMBER) { "look.$field must be a number" }
                val value = reader.nextDouble() // strict mode rejects NaN/Infinity and overflow
                require(value.isFinite()) { "look.$field must be finite" }
                if (field == "yaw_deg") yaw = value else pitch = value
            }
            reader.endObject()
            return yaw to pitch
        }

        private fun readNames(reader: JsonReader, field: String): List<String> {
            require(reader.peek() == JsonToken.BEGIN_ARRAY) { "$field must be an array of strings" }
            val names = ArrayList<String>()
            reader.beginArray()
            while (reader.hasNext()) {
                require(reader.peek() == JsonToken.STRING) { "$field must contain only strings" }
                require(names.size < MAX_NAMES_PER_LIST) { "$field has more than $MAX_NAMES_PER_LIST entries" }
                names += reader.nextString()
            }
            reader.endArray()
            return names
        }
    }
}
