package dev.clef.lamo;

import java.util.Map;

/** Just enough JSON for flat event records: strings, numbers, booleans, null, maps, lists and enums. */
final class Json {
    private Json() {}

    static String line(Event event) {
        StringBuilder out = new StringBuilder(256);
        out.append("{\"tick\":").append(event.tick()).append(",\"ms\":").append(event.epochMs()).append(",\"player\":");
        value(out, event.player());
        out.append(",\"type\":");
        value(out, event.type());
        event.fields().forEach((key, v) -> {
            out.append(',');
            string(out, key);
            out.append(':');
            value(out, v);
        });
        return out.append('}').toString();
    }

    static String of(Map<String, ?> object) {
        StringBuilder out = new StringBuilder(128);
        value(out, object);
        return out.toString();
    }

    static void value(StringBuilder out, Object v) {
        switch (v) {
            case null -> out.append("null");
            case Boolean b -> out.append(b.booleanValue());
            case Double d -> number(out, d);
            case Float f -> number(out, f);
            case Number n -> out.append(n);
            case Map<?, ?> map -> {
                out.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> entry : map.entrySet()) {
                    if (!first) {
                        out.append(',');
                    }
                    first = false;
                    string(out, String.valueOf(entry.getKey()));
                    out.append(':');
                    value(out, entry.getValue());
                }
                out.append('}');
            }
            case Iterable<?> items -> {
                out.append('[');
                boolean first = true;
                for (Object item : items) {
                    if (!first) {
                        out.append(',');
                    }
                    first = false;
                    value(out, item);
                }
                out.append(']');
            }
            default -> string(out, v.toString());
        }
    }

    private static void number(StringBuilder out, double d) {
        if (Double.isNaN(d) || Double.isInfinite(d)) {
            out.append("null");
        } else {
            out.append(Math.abs(d) < 1e12 ? Math.round(d * 10_000) / 10_000.0 : d);
        }
    }

    private static void string(StringBuilder out, String s) {
        out.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> out.append("\\\"");
                case '\\' -> out.append("\\\\");
                case '\n' -> out.append("\\n");
                case '\r' -> out.append("\\r");
                case '\t' -> out.append("\\t");
                default -> {
                    if (c < 0x20) {
                        out.append(String.format("\\u%04x", (int) c));
                    } else {
                        out.append(c);
                    }
                }
            }
        }
        out.append('"');
    }
}
