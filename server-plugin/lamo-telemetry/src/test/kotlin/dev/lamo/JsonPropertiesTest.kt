package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.Generators.longs
import dev.hegel.Generators.oneOf
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue

class JsonPropertiesTest {
    @HegelTest
    fun anyStringComesBackFromAParserWithNoRawControlCharacters(tc: TestCase) {
        val s = tc.draw(oneOf(text(), escapeHeavyText(60)))
        val json = Json.of(mapOf("k" to s))
        assertEquals(s, parseStrictly(json).asJsonObject.get("k").asString)
        assertTrue(json.none { it < ' ' }, "JSON forbids raw control characters, and JSONL needs one line per record")
    }

    @HegelTest
    fun aRecordHasItsFixedKeysFirstThenTheFieldsInOrder(tc: TestCase) {
        val event = tc.draw(event)
        val parsed = parseStrictly(Json.line(event)).asJsonObject
        assertEquals(listOf("tick", "ms", "player", "type") + event.fields.keys, parsed.keySet().toList())
        assertEquals(event.tick, parsed.get("tick").asLong)
        assertEquals(event.epochMs, parsed.get("ms").asLong)
        assertWritten(event.player, parsed.get("player"))
        assertWritten(event.type, parsed.get("type"))
        assertWritten(event.fields, com.google.gson.JsonObject().also { fields -> parsed.entrySet().drop(4).forEach { fields.add(it.key, it.value) } })
    }

    @HegelTest
    fun doublesAreWrittenToFourDecimalsAndNonFiniteOnesAsNull(tc: TestCase) {
        val d = tc.draw(doubles())
        assertWritten(d, parseStrictly(Json.of(mapOf("d" to d))).asJsonObject.get("d"))
    }

    @HegelTest
    fun aValueWithFourDecimalsIsWrittenBackExactly(tc: TestCase) {
        val d = tc.draw(longs().min(-100_000_000_000_000L).max(100_000_000_000_000L)) / 10_000.0
        assertEquals(d, parseStrictly(Json.of(mapOf("d" to d))).asJsonObject.get("d").asDouble)
    }
}
