package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class JsonTest {
    @Test
    fun chatUnicodeSeparatorsRoundTripInOneJsonRecord() {
        val message = "one\u2028two\u2029three\u0085four"
        val line = Json.line(Event(1, 2, "lamo", "chat", mapOf("message" to message)))
        assertEquals(message, com.google.gson.JsonParser.parseString(line).asJsonObject["message"].asString)
        assertEquals(1, line.split('\n').size)
    }

    @Test
    fun recordHasTheFixedKeysThenTheFields() {
        val event = Event(12, 1_700_000_000_123L, "lamo", "damage", mapOf("cause" to "LAVA", "amount" to 4.0))
        assertEquals("""{"tick":12,"ms":1700000000123,"player":"lamo","type":"damage","cause":"LAVA","amount":4.0}""", Json.line(event))
    }

    @Test
    fun runMarkersHaveANullPlayer() {
        assertEquals("""{"tick":1,"ms":2,"player":null,"type":"run_stop"}""", Json.line(Event(1, 2, null, "run_stop", emptyMap())))
    }

    @Test
    fun stringsAreEscaped() {
        assertEquals("""{"k":"a\"b\\c\nd\u0001"}""", Json.of(mapOf("k" to "a\"b\\c\nd\u0001")))
    }

    @Test
    fun numbersAreRoundedAndNonFiniteBecomeNull() {
        assertEquals("""{"a":900.5,"b":0.1235,"c":null,"d":7}""", Json.of(mapOf("a" to 900.5, "b" to 0.12345678, "c" to Double.NaN, "d" to 7)))
    }

    @Test
    fun nestedMapsAndListsKeepOrder() {
        assertEquals("""{"at":{"x":1,"y":2},"tracked":["lamo","x"]}""", Json.of(mapOf("at" to mapOf("x" to 1, "y" to 2), "tracked" to listOf("lamo", "x"))))
    }

    @Test
    fun aFieldCannotShadowAFixedKey() {
        assertThrows<IllegalArgumentException> { Event(1, 2, "lamo", "x", mapOf("tick" to 3)) }
    }
}
