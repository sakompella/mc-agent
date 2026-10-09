package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.*;

import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

class InputRequestTest {
    private static void rejects(String body) {
        assertThrows(IllegalArgumentException.class, () -> InputRequest.parse(body), body);
    }

    @Test
    void namesAreExactlyTheSupportedSet() {
        assertEquals(22, InputRequest.NAMES.size());
        assertTrue(InputRequest.NAMES.containsAll(List.of("forward", "back", "left", "right", "jump", "sneak",
                "sprint", "attack", "use", "inventory", "drop", "hotbar_1", "hotbar_9", "close_screen", "respawn")));
        assertThrows(UnsupportedOperationException.class, () -> InputRequest.NAMES.add("x"));
    }

    @Test
    void parsesValidBodies() {
        InputRequest r = InputRequest.parse(
                " {\"hold\":[\"forward\",\"sprint\"],\"release\":[\"back\"],\"tap\":[\"hotbar_3\"],\"release_all\":true} ");
        assertEquals(List.of("forward", "sprint"), r.hold());
        assertEquals(List.of("back"), r.release());
        assertEquals(List.of("hotbar_3"), r.tap());
        assertTrue(r.releaseAll());
        assertEquals(0.0, r.yawDeg());
        assertEquals(0.0, r.pitchDeg());

        InputRequest empty = InputRequest.parse("{}");
        assertEquals(List.of(), empty.hold());
        assertFalse(empty.releaseAll());
    }

    @Test
    void holdMsIsOptionalAndBounded() {
        assertEquals(0, InputRequest.parse("{\"hold\":[\"forward\"]}").holdMs());
        assertEquals(250, InputRequest.parse("{\"hold\":[\"forward\"],\"hold_ms\":250}").holdMs());
        assertEquals(5000, InputRequest.parse("{\"hold_ms\":5000}").holdMs());
        rejects("{\"hold_ms\":0}");
        rejects("{\"hold_ms\":-1}");
        rejects("{\"hold_ms\":5001}");
        rejects("{\"hold_ms\":2.5}");
        rejects("{\"hold_ms\":\"250\"}");
        rejects("{\"hold_ms\":null}");
        rejects("{\"hold_ms\":1,\"hold_ms\":2}");
    }

    @Test
    void everyNameIsAccepted() {
        String all = InputRequest.NAMES.stream().map(n -> "\"" + n + "\"").collect(Collectors.joining(","));
        assertEquals(InputRequest.NAMES.size(), InputRequest.parse("{\"tap\":[" + all + "]}").tap().size());
    }

    @Test
    void rejectsBadJsonAndWrongTopLevel() {
        rejects(null);
        rejects("");
        rejects("   ");
        rejects("{");
        rejects("{\"hold\":[}");
        rejects("[]");
        rejects("\"hold\"");
        rejects("null");
        rejects("42");
        rejects("true");
        rejects("{} {}");
        rejects("{}x");
        rejects("{hold:[]}");
        rejects("{'hold':[]}");
        rejects("{\"hold\":[],}");
    }

    @Test
    void rejectsWrongFieldTypes() {
        rejects("{\"hold\":\"forward\"}");
        rejects("{\"hold\":null}");
        rejects("{\"hold\":{}}");
        rejects("{\"hold\":5}");
        rejects("{\"hold\":[1]}");
        rejects("{\"hold\":[null]}");
        rejects("{\"hold\":[true]}");
        rejects("{\"hold\":[[\"forward\"]]}");
        rejects("{\"hold\":[{}]}");
        rejects("{\"tap\":1.5}");
        rejects("{\"release\":false}");
        rejects("{\"release_all\":\"true\"}");
        rejects("{\"release_all\":1}");
        rejects("{\"release_all\":null}");
        rejects("{\"release_all\":[]}");
    }

    @Test
    void rejectsUnknownNamesAndCase() {
        rejects("{\"hold\":[\"fly\"]}");
        rejects("{\"hold\":[\"Forward\"]}");
        rejects("{\"tap\":[\"\"]}");
        rejects("{\"tap\":[\"hotbar_0\"]}");
        rejects("{\"tap\":[\"hotbar_10\"]}");
        rejects("{\"release\":[\" jump\"]}");
    }

    @Test
    void rejectsUnknownAndDuplicateFields() {
        rejects("{\"foo\":1}");
        rejects("{\"yaw\":10}");
        rejects("{\"pitch\":10}");
        rejects("{\"yawDeg\":10}");
        rejects("{\"pitchDeg\":10}");
        rejects("{\"yaw_deg\":1,\"pitch_deg\":2}");
        rejects("{\"look\":{\"yaw\":1}}");
        rejects("{\"Hold\":[]}");
        rejects("{\"hold\":[],\"hold\":[]}");
    }

    @Test
    void parsesLookWithExactDecimals() {
        InputRequest r = InputRequest.parse("{\"look\":{\"yaw_deg\":-12.5,\"pitch_deg\":0.1}}");
        assertEquals(-12.5, r.yawDeg());
        assertEquals(0.1, r.pitchDeg());
        assertEquals(180.0, InputRequest.parse("{\"look\":{\"yaw_deg\":1.8e2}}").yawDeg());
        InputRequest yawOnly = InputRequest.parse("{\"look\":{\"yaw_deg\":33.25}}");
        assertEquals(33.25, yawOnly.yawDeg());
        assertEquals(0.0, yawOnly.pitchDeg());
        InputRequest pitchOnly = InputRequest.parse("{\"look\":{\"pitch_deg\":-89.999}}");
        assertEquals(0.0, pitchOnly.yawDeg());
        assertEquals(-89.999, pitchOnly.pitchDeg());
        assertEquals(0.0, InputRequest.parse("{\"look\":{}}").yawDeg());
    }

    @Test
    void rejectsBadLook() {
        rejects("{\"look\":null}");
        rejects("{\"look\":5}");
        rejects("{\"look\":[]}");
        rejects("{\"look\":\"x\"}");
        rejects("{\"look\":{\"yaw_deg\":\"1\"}}");
        rejects("{\"look\":{\"yaw_deg\":null}}");
        rejects("{\"look\":{\"pitch_deg\":true}}");
        rejects("{\"look\":{\"pitch_deg\":[1]}}");
        rejects("{\"look\":{\"yaw_deg\":NaN}}");
        rejects("{\"look\":{\"yaw_deg\":Infinity}}");
        rejects("{\"look\":{\"pitch_deg\":-Infinity}}");
        rejects("{\"look\":{\"pitch_deg\":1e999}}");
        rejects("{\"look\":{\"yaw\":1}}");
        rejects("{\"look\":{\"yawDeg\":1}}");
        rejects("{\"look\":{\"roll_deg\":1}}");
        rejects("{\"look\":{\"yaw_deg\":1,\"yaw_deg\":2}}");
    }

    @Test
    void rejectsNonFiniteNumbers() {
        rejects("{\"yaw\":NaN}");
        rejects("{\"yaw\":Infinity}");
        rejects("{\"yaw\":1e999}");
        assertThrows(IllegalArgumentException.class,
                () -> new InputRequest(List.of(), List.of(), List.of(), false, Double.NaN, 0));
        assertThrows(IllegalArgumentException.class,
                () -> new InputRequest(List.of(), List.of(), List.of(), false, 0, Double.POSITIVE_INFINITY));
    }

    @Test
    void enforcesLimits() {
        String name = "\"jump\"";
        String ok = IntStream.range(0, InputRequest.MAX_NAMES_PER_LIST).mapToObj(i -> name).collect(Collectors.joining(","));
        assertEquals(InputRequest.MAX_NAMES_PER_LIST, InputRequest.parse("{\"tap\":[" + ok + "]}").tap().size());
        rejects("{\"tap\":[" + ok + "," + name + "]}");

        String padded = "{\"tap\":[]}" + " ".repeat(InputRequest.MAX_BODY_CHARS);
        rejects(padded);
        String exactly = "{}" + " ".repeat(InputRequest.MAX_BODY_CHARS - 2);
        assertDoesNotThrow(() -> InputRequest.parse(exactly));
    }

    @Test
    void recordRejectsBadDirectConstruction() {
        assertThrows(IllegalArgumentException.class,
                () -> new InputRequest(null, List.of(), List.of(), false, 0, 0));
        assertThrows(IllegalArgumentException.class,
                () -> new InputRequest(List.of("nope"), List.of(), List.of(), false, 0, 0));
    }
}
