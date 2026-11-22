package dev.lamo

import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class JsonTest {
    @Test
    fun chatUnicodeSeparatorsRoundTripInOneJsonRecord() {
        val message = "one\u2028two\u2029three\u0085four"
        val line = Json.line(Event(1, 2, "lamo", "chat", mapOf("message" to message)))
        assertEquals(message, JsonParser.parseString(line).asJsonObject["message"].asString)
        assertEquals(1, line.split('\n').size)
    }

    @Test
    fun runMarkersHaveANullPlayer() {
        assertEquals("""{"tick":1,"ms":2,"player":null,"type":"run_stop"}""", Json.line(Event(1, 2, null, "run_stop", emptyMap())))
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
