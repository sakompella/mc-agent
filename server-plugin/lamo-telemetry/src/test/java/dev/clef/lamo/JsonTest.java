package dev.clef.lamo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class JsonTest {
    @Test
    void recordHasTheFixedKeysThenTheFields() {
        Event event = new Event(12, 1_700_000_000_123L, "lamo", "damage", Fields.of("cause", "LAVA", "amount", 4.0));
        assertEquals("{\"tick\":12,\"ms\":1700000000123,\"player\":\"lamo\",\"type\":\"damage\",\"cause\":\"LAVA\",\"amount\":4.0}", Json.line(event));
    }

    @Test
    void runMarkersHaveANullPlayer() {
        assertEquals("{\"tick\":1,\"ms\":2,\"player\":null,\"type\":\"run_stop\"}", Json.line(new Event(1, 2, null, "run_stop", Map.of())));
    }

    @Test
    void stringsAreEscaped() {
        assertEquals("\"a\\\"b\\\\c\\nd\\u0001\"", Json.of(Map.of("k", "a\"b\\c\nd\u0001")).replaceFirst("^\\{\"k\":", "").replaceFirst("}$", ""));
    }

    @Test
    void numbersAreRoundedAndNonFiniteBecomeNull() {
        assertEquals("{\"a\":900.5,\"b\":0.1235,\"c\":null,\"d\":7}", Json.of(new java.util.LinkedHashMap<>(Fields.of("a", 900.5, "b", 0.12345678, "c", Double.NaN, "d", 7))));
    }

    @Test
    void nestedMapsAndListsKeepOrder() {
        assertEquals("{\"at\":{\"x\":1,\"y\":2},\"tracked\":[\"lamo\",\"x\"]}", Json.of(Fields.of("at", Fields.of("x", 1, "y", 2), "tracked", List.of("lamo", "x"))));
    }

    @Test
    void aFieldCannotShadowAFixedKey() {
        assertThrows(IllegalArgumentException.class, () -> new Event(1, 2, "lamo", "x", Fields.of("tick", 3)));
    }
}
