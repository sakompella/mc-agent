package dev.lamo

import com.google.gson.JsonElement
import com.google.gson.JsonParser
import com.google.gson.Strictness
import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken
import dev.hegel.Generator
import dev.hegel.Generators.booleans
import dev.hegel.Generators.characters
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.floats
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.longs
import dev.hegel.Generators.oneOf
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.TestCase
import java.io.StringReader
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue

private val fixedKeys = setOf("tick", "ms", "player", "type")

private val awkwardCharacters = sampledFrom("\"", "\\", "\n", "\r", "\t", "\b", "\u000c", "\u0000", "\u001f", "\u007f", "\u2028", "/", " ")

/** Text with the characters JSON must escape in every case, which uniform Unicode would almost never produce. */
internal fun escapeHeavyText(maxSize: Int): Generator<String> = lists(oneOf(awkwardCharacters, characters())).maxSize(maxSize).map { it.joinToString("") }

private val key = escapeHeavyText(12)

/** Any value [Json] writes: scalars of every number type, strings, and lists and maps of them. */
internal fun jsonValue(tc: TestCase, depth: Int = 0): Any? =
    when (tc.draw(integers().min(0).max(if (depth >= 2) 5 else 7))) {
        0 -> null
        1 -> tc.draw(booleans())
        2 -> tc.draw(longs())
        3 -> tc.draw(escapeHeavyText(30))
        4 -> tc.draw(doubles())
        5 -> tc.draw(floats())
        6 -> List(tc.draw(integers().min(0).max(4))) { jsonValue(tc, depth + 1) }
        else -> tc.draw(lists(key).maxSize(4)).distinct().associateWith { jsonValue(tc, depth + 1) }
    }

private val fieldKey = key.filter { it !in fixedKeys }

private val eventType: Generator<String> =
    oneOf(sampledFrom("tick", "damage", "join", "chat", "move_block"), text().minSize(1).maxSize(20).filter { it.isNotBlank() })

internal val event: Generator<Event> = composite { tc: TestCase ->
    val keys = tc.draw(lists(fieldKey).maxSize(5)).distinct()
    Event(
        tc.draw(longs()),
        tc.draw(longs()),
        if (tc.draw(booleans())) tc.draw(text().maxSize(16)) else null,
        tc.draw(eventType),
        keys.associateWith { jsonValue(tc) },
    )
}

/** Parses with a real, strict JSON reader, so the property tests do not trust the code under test to read its own output. */
internal fun parseStrictly(json: String): JsonElement {
    return JsonReader(StringReader(json)).use { reader ->
        reader.strictness = Strictness.STRICT
        JsonParser.parseReader(reader).also { assertTrue(reader.peek() == JsonToken.END_DOCUMENT, "text after the value") }
    }
}

/** [expected] is what was handed to [Json]; [actual] is what came back out of a parser. */
internal fun assertWritten(expected: Any?, actual: JsonElement) {
    when (expected) {
        null -> assertTrue(actual.isJsonNull)
        is Boolean -> assertEquals(expected, actual.asBoolean)
        is Long -> {
            assertTrue(actual.isJsonPrimitive && actual.asJsonPrimitive.isNumber)
            assertEquals(expected.toBigInteger(), actual.asBigInteger)
        }
        is String -> assertEquals(expected, actual.asString)
        is Double -> assertWrittenDouble(expected, actual)
        is Float -> assertWrittenDouble(expected.toDouble(), actual)
        is List<*> -> {
            assertEquals(expected.size, actual.asJsonArray.size())
            expected.zip(actual.asJsonArray).forEach { (item, parsed) -> assertWritten(item, parsed) }
        }
        is Map<*, *> -> {
            assertEquals(expected.keys.toList(), actual.asJsonObject.keySet().toList())
            expected.forEach { (k, item) -> assertWritten(item, actual.asJsonObject.get(k as String)) }
        }
        else -> error("not a generated value: $expected")
    }
}

private fun assertWrittenDouble(expected: Double, actual: JsonElement) {
    when {
        expected.isNaN() || expected.isInfinite() -> assertTrue(actual.isJsonNull, "$expected is not JSON")
        Math.abs(expected) < 1e12 -> assertEquals(expected, actual.asDouble, 1e-4)
        else -> assertEquals(expected, actual.asDouble)
    }
}
