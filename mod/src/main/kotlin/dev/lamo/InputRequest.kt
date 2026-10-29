package dev.lamo

import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken

enum class ClickButton(val wire: String, val glfw: Int) {
    LEFT("left", 0),
    RIGHT("right", 1);

    companion object {
        fun fromWire(name: String): ClickButton? = entries.firstOrNull { it.wire == name }
    }
}

/** Exactly one target on the open screen: a frame fraction or a menu slot index. */
sealed interface ClickTarget {
    data class Point(val x: Double, val y: Double) : ClickTarget {
        init {
            require(x in 0.0..1.0) { "click.x must be 0..1" }
            require(y in 0.0..1.0) { "click.y must be 0..1" }
        }
    }

    data class Slot(val index: Int) : ClickTarget {
        init {
            require(index in 0..999) { "click.slot must be 0..999" }
        }
    }
}

data class ClickRequest(val target: ClickTarget, val button: ClickButton, val shift: Boolean, val screen: Long) {
    init {
        require(screen >= 1) { "click.screen must be a positive integer" }
    }
}

/**
 * A validated input request.
 *
 * JSON body: an object with optional fields `hold`, `release`, `tap` (arrays of [Action] names), `release_all` (boolean) and `look`, an object with optional
 * finite numbers `yaw_deg` and `pitch_deg` (missing means 0), or `aim`, an object with the finite numbers `yaw_deg` and `pitch_deg` both given, not both;
 * [look] is a [Turn] for `look`, an [Aim] for `aim`, and null when the body has neither. `hold_ms` is an optional integer 1..[MAX_HOLD_MS]: the keys in `hold`
 * are released that long after the request is applied (missing means held until released). `click` is an object with either `x` and `y` (finite numbers 0..1:
 * the point of the frame, from its top left) or `slot` (integer 0..999), `screen` (a positive integer: the `X-Screen-Id` of the frame the click was chosen on)
 * and optional `button` (`left`, the default, or `right`) and `shift` (boolean, default false). `measure` (boolean) makes the request start a measured hold:
 * the control status reports how far the player moved over it ([ControlSession]). Unknown or duplicate fields, in the body, in `look`, `aim` or `click`, are
 * rejected.
 */
data class InputRequest(
    val hold: List<Action> = emptyList(),
    val release: List<Action> = emptyList(),
    val tap: List<Action> = emptyList(),
    val releaseAll: Boolean = false,
    val look: Look? = null,
    /** 0 means no expiry. */
    val holdMs: Long = 0,
    val click: ClickRequest? = null,
    val measure: Boolean = false,
) {
    init {
        require(holdMs in 0..MAX_HOLD_MS) { "holdMs must be 0..$MAX_HOLD_MS" }
        for ((field, names) in listOf("hold" to hold, "release" to release, "tap" to tap)) {
            require(names.size <= MAX_NAMES_PER_LIST) { "$field has more than $MAX_NAMES_PER_LIST entries" }
        }
    }

    companion object {
        const val MAX_NAMES_PER_LIST = 32
        const val MAX_HOLD_MS = 5000L

        internal fun readObject(reader: JsonReader): InputRequest {
            require(reader.peek() == JsonToken.BEGIN_OBJECT) { "input must be a JSON object" }
            reader.beginObject()
            var hold = emptyList<String>()
            var release = emptyList<String>()
            var tap = emptyList<String>()
            var releaseAll = false
            var look: Look? = null
            var holdMs = 0L
            var click: ClickRequest? = null
            var measure = false
            val seen = HashSet<String>()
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
                    "look",
                    "aim" -> {
                        require(look == null) { "look and aim cannot both be given" }
                        val (yaw, pitch) = readAngles(reader, field, required = field == "aim")
                        look = if (field == "aim") Aim(yaw, pitch) else Turn(yaw, pitch)
                    }
                    "hold_ms" -> {
                        require(reader.peek() == JsonToken.NUMBER) { "hold_ms must be an integer" }
                        holdMs = reader.nextLong()
                        require(holdMs in 1..MAX_HOLD_MS) { "hold_ms must be 1..$MAX_HOLD_MS" }
                    }
                    "click" -> click = readClick(reader)
                    "measure" -> {
                        require(reader.peek() == JsonToken.BOOLEAN) { "measure must be a boolean" }
                        measure = reader.nextBoolean()
                    }
                    else -> throw IllegalArgumentException("unknown field: $field")
                }
            }
            reader.endObject()
            // Names are checked after the whole object is read: a syntax or field fault anywhere wins.
            return InputRequest(
                actions("hold", hold),
                actions("release", release),
                actions("tap", tap),
                releaseAll,
                look,
                holdMs,
                click,
                measure,
            )
        }

        private fun actions(field: String, names: List<String>): List<Action> = names.map {
            Action.fromWire(it) ?: throw IllegalArgumentException("unknown input name in $field: $it")
        }

        /** The `yaw_deg` and `pitch_deg` of a `look` or `aim` object: a missing one is 0, or an error when [required]. */
        private fun readAngles(reader: JsonReader, name: String, required: Boolean): Pair<Double, Double> {
            require(reader.peek() == JsonToken.BEGIN_OBJECT) { "$name must be an object" }
            val angles = HashMap<String, Double>()
            reader.beginObject()
            while (reader.hasNext()) {
                val field = reader.nextName()
                require(field !in angles) { "duplicate $name field: $field" }
                require(field == "yaw_deg" || field == "pitch_deg") { "unknown $name field: $field" }
                require(reader.peek() == JsonToken.NUMBER) { "$name.$field must be a number" }
                val value = reader.nextDouble() // strict mode rejects NaN/Infinity and overflow
                require(value.isFinite()) { "$name.$field must be finite" }
                angles[field] = value
            }
            reader.endObject()
            if (required) for (field in listOf("yaw_deg", "pitch_deg")) require(field in angles) { "$name.$field is missing" }
            return Pair(angles["yaw_deg"] ?: 0.0, angles["pitch_deg"] ?: 0.0)
        }

        private fun readClick(reader: JsonReader): ClickRequest {
            require(reader.peek() == JsonToken.BEGIN_OBJECT) { "click must be an object" }
            var x: Double? = null
            var y: Double? = null
            var slot: Int? = null
            var screen: Long? = null
            var button = ClickButton.LEFT
            var shift = false
            val seen = HashSet<String>()
            reader.beginObject()
            while (reader.hasNext()) {
                val field = reader.nextName()
                require(seen.add(field)) { "duplicate click field: $field" }
                when (field) {
                    "x" -> x = readFraction(reader, field)
                    "y" -> y = readFraction(reader, field)
                    "slot" -> {
                        require(reader.peek() == JsonToken.NUMBER) { "click.slot must be an integer" }
                        val value = reader.nextLong()
                        require(value in 0..999) { "click.slot must be 0..999" }
                        slot = value.toInt()
                    }
                    "screen" -> {
                        require(reader.peek() == JsonToken.NUMBER) { "click.screen must be an integer" }
                        screen = reader.nextLong()
                    }
                    "button" -> {
                        require(reader.peek() == JsonToken.STRING) { "click.button must be a string" }
                        val name = reader.nextString()
                        button = requireNotNull(ClickButton.fromWire(name)) { "unknown click button: $name" }
                    }
                    "shift" -> {
                        require(reader.peek() == JsonToken.BOOLEAN) { "click.shift must be a boolean" }
                        shift = reader.nextBoolean()
                    }
                    else -> throw IllegalArgumentException("unknown click field: $field")
                }
            }
            reader.endObject()
            val target =
                if (slot != null) {
                    require(x == null && y == null) { "click must name either slot or x and y, not both" }
                    ClickTarget.Slot(slot)
                } else {
                    ClickTarget.Point(requireNotNull(x) { "click.x is missing" }, requireNotNull(y) { "click.y is missing" })
                }
            return ClickRequest(target, button, shift, requireNotNull(screen) { "click.screen is missing" })
        }

        private fun readFraction(reader: JsonReader, field: String): Double {
            require(reader.peek() == JsonToken.NUMBER) { "click.$field must be a number" }
            return reader.nextDouble() // strict mode rejects NaN/Infinity and overflow; ClickTarget.Point checks the range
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
