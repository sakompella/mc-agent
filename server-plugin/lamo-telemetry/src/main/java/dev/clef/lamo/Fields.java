package dev.clef.lamo;

import java.util.LinkedHashMap;
import java.util.Map;
import org.bukkit.Location;

final class Fields {
    private Fields() {}

    /** Alternating keys and values, kept in order. */
    static Map<String, Object> of(Object... keysAndValues) {
        if (keysAndValues.length % 2 != 0) {
            throw new IllegalArgumentException("keys and values must pair up");
        }
        Map<String, Object> fields = new LinkedHashMap<>();
        for (int i = 0; i < keysAndValues.length; i += 2) {
            fields.put((String) keysAndValues[i], keysAndValues[i + 1]);
        }
        return fields;
    }

    static Map<String, Object> position(Location at) {
        return of("world", at.getWorld() == null ? null : at.getWorld().getName(), "x", at.getX(), "y", at.getY(), "z", at.getZ());
    }
}
