package dev.clef.bridge;

import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;
import java.io.IOException;
import java.io.StringReader;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.stream.IntStream;

/**
 * A validated input request.
 *
 * <p>JSON body: an object with optional fields {@code hold}, {@code release}, {@code tap} (arrays of
 * names in {@link #NAMES}), {@code release_all} (boolean) and {@code look}, an object with optional
 * finite numbers {@code yaw_deg} and {@code pitch_deg} (missing means 0). {@code hold_ms} is an
 * optional integer 1..{@link #MAX_HOLD_MS}: the keys in {@code hold} are released that long after
 * the request is applied (missing means held until released). Unknown or duplicate fields, in the
 * body or in {@code look}, are rejected.
 */
public record InputRequest(
        List<String> hold,
        List<String> release,
        List<String> tap,
        boolean releaseAll,
        double yawDeg,
        double pitchDeg,
        long holdMs) {

    public static final int MAX_BODY_CHARS = 4096;
    public static final int MAX_NAMES_PER_LIST = 32;
    public static final long MAX_HOLD_MS = 5000;

    public static final Set<String> NAMES;

    static {
        Set<String> names = new LinkedHashSet<>(List.of(
                "forward", "back", "left", "right", "jump", "sneak", "sprint",
                "attack", "use", "inventory", "drop"));
        IntStream.rangeClosed(1, 9).forEach(i -> names.add("hotbar_" + i));
        names.add("close_screen");
        names.add("respawn");
        NAMES = java.util.Collections.unmodifiableSet(names);
    }

    public InputRequest(
            List<String> hold, List<String> release, List<String> tap, boolean releaseAll, double yawDeg, double pitchDeg) {
        this(hold, release, tap, releaseAll, yawDeg, pitchDeg, 0);
    }

    /** {@code holdMs} 0 means no expiry. */
    public InputRequest {
        if (holdMs < 0 || holdMs > MAX_HOLD_MS) {
            throw new IllegalArgumentException("holdMs must be 0.." + MAX_HOLD_MS);
        }
        hold = validatedNames("hold", hold);
        release = validatedNames("release", release);
        tap = validatedNames("tap", tap);
        if (!Double.isFinite(yawDeg)) {
            throw new IllegalArgumentException("yawDeg must be finite");
        }
        if (!Double.isFinite(pitchDeg)) {
            throw new IllegalArgumentException("pitchDeg must be finite");
        }
    }

    public static InputRequest parse(String body) {
        if (body == null) {
            throw new IllegalArgumentException("body is null");
        }
        if (body.length() > MAX_BODY_CHARS) {
            throw new IllegalArgumentException("body longer than " + MAX_BODY_CHARS + " chars");
        }
        try (JsonReader reader = new JsonReader(new StringReader(body))) {
            reader.setStrictness(com.google.gson.Strictness.STRICT);
            InputRequest request = readObject(reader);
            if (reader.peek() != JsonToken.END_DOCUMENT) {
                throw new IllegalArgumentException("trailing content after JSON object");
            }
            return request;
        } catch (IOException | IllegalStateException | NumberFormatException e) {
            throw new IllegalArgumentException("invalid JSON: " + e.getMessage(), e);
        }
    }

    private static InputRequest readObject(JsonReader reader) throws IOException {
        if (reader.peek() != JsonToken.BEGIN_OBJECT) {
            throw new IllegalArgumentException("body must be a JSON object");
        }
        List<String> hold = List.of();
        List<String> release = List.of();
        List<String> tap = List.of();
        boolean releaseAll = false;
        double[] look = {0.0, 0.0};
        long holdMs = 0;
        Set<String> seen = new HashSet<>();
        reader.beginObject();
        while (reader.hasNext()) {
            String field = reader.nextName();
            if (!seen.add(field)) {
                throw new IllegalArgumentException("duplicate field: " + field);
            }
            switch (field) {
                case "hold" -> hold = readNames(reader, field);
                case "release" -> release = readNames(reader, field);
                case "tap" -> tap = readNames(reader, field);
                case "release_all" -> {
                    if (reader.peek() != JsonToken.BOOLEAN) {
                        throw new IllegalArgumentException("release_all must be a boolean");
                    }
                    releaseAll = reader.nextBoolean();
                }
                case "look" -> look = readLook(reader);
                case "hold_ms" -> {
                    if (reader.peek() != JsonToken.NUMBER) {
                        throw new IllegalArgumentException("hold_ms must be an integer");
                    }
                    holdMs = reader.nextLong();
                    if (holdMs < 1 || holdMs > MAX_HOLD_MS) {
                        throw new IllegalArgumentException("hold_ms must be 1.." + MAX_HOLD_MS);
                    }
                }
                default -> throw new IllegalArgumentException("unknown field: " + field);
            }
        }
        reader.endObject();
        return new InputRequest(hold, release, tap, releaseAll, look[0], look[1], holdMs);
    }

    private static double[] readLook(JsonReader reader) throws IOException {
        if (reader.peek() != JsonToken.BEGIN_OBJECT) {
            throw new IllegalArgumentException("look must be an object");
        }
        double yaw = 0.0;
        double pitch = 0.0;
        Set<String> seen = new HashSet<>();
        reader.beginObject();
        while (reader.hasNext()) {
            String field = reader.nextName();
            if (!seen.add(field)) {
                throw new IllegalArgumentException("duplicate look field: " + field);
            }
            if (!field.equals("yaw_deg") && !field.equals("pitch_deg")) {
                throw new IllegalArgumentException("unknown look field: " + field);
            }
            if (reader.peek() != JsonToken.NUMBER) {
                throw new IllegalArgumentException("look." + field + " must be a number");
            }
            double value = reader.nextDouble(); // strict mode rejects NaN/Infinity and overflow
            if (!Double.isFinite(value)) {
                throw new IllegalArgumentException("look." + field + " must be finite");
            }
            if (field.equals("yaw_deg")) {
                yaw = value;
            } else {
                pitch = value;
            }
        }
        reader.endObject();
        return new double[] {yaw, pitch};
    }

    private static List<String> readNames(JsonReader reader, String field) throws IOException {
        if (reader.peek() != JsonToken.BEGIN_ARRAY) {
            throw new IllegalArgumentException(field + " must be an array of strings");
        }
        List<String> names = new ArrayList<>();
        reader.beginArray();
        while (reader.hasNext()) {
            if (reader.peek() != JsonToken.STRING) {
                throw new IllegalArgumentException(field + " must contain only strings");
            }
            if (names.size() >= MAX_NAMES_PER_LIST) {
                throw new IllegalArgumentException(field + " has more than " + MAX_NAMES_PER_LIST + " entries");
            }
            names.add(reader.nextString());
        }
        reader.endArray();
        return names;
    }

    private static List<String> validatedNames(String field, List<String> names) {
        if (names == null) {
            throw new IllegalArgumentException(field + " is null");
        }
        if (names.size() > MAX_NAMES_PER_LIST) {
            throw new IllegalArgumentException(field + " has more than " + MAX_NAMES_PER_LIST + " entries");
        }
        for (String name : names) {
            if (name == null || !NAMES.contains(name)) {
                throw new IllegalArgumentException("unknown input name in " + field + ": " + name);
            }
        }
        return List.copyOf(names);
    }
}
