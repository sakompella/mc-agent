package dev.clef.lamo;

import java.util.Map;
import java.util.Set;

/** One telemetry record. {@code player} is null for run markers. Field keys must not shadow the four fixed keys. */
record Event(long tick, long epochMs, String player, String type, Map<String, Object> fields) {
    private static final Set<String> FIXED_KEYS = Set.of("tick", "ms", "player", "type");

    Event {
        if (type == null || type.isBlank()) {
            throw new IllegalArgumentException("event type is required");
        }
        for (String key : fields.keySet()) {
            if (FIXED_KEYS.contains(key)) {
                throw new IllegalArgumentException("field key " + key + " is reserved");
            }
        }
    }
}
