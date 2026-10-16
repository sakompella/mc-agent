package dev.lamo

import kotlin.math.abs

/** Just enough JSON for flat event records: strings, numbers, booleans, null, maps, lists and enums. */
internal object Json {
    fun line(event: Event): String = buildString(256) {
        append("{\"tick\":").append(event.tick).append(",\"ms\":").append(event.epochMs).append(",\"player\":")
        value(event.player)
        append(",\"type\":")
        value(event.type)
        for ((key, v) in event.fields) {
            append(',')
            string(key)
            append(':')
            value(v)
        }
        append('}')
    }

    fun of(obj: Map<String, Any?>): String = buildString(128) { value(obj) }

    private fun StringBuilder.value(v: Any?) {
        when (v) {
            null -> append("null")
            is Boolean -> append(v)
            is Double -> number(v)
            is Float -> number(v.toDouble())
            is Number -> append(v)
            is Map<*, *> -> joined('{', '}', v.entries) { entry ->
                string(entry.key.toString())
                append(':')
                value(entry.value)
            }
            is Iterable<*> -> joined('[', ']', v) { value(it) }
            else -> string(v.toString())
        }
    }

    private fun <T> StringBuilder.joined(open: Char, close: Char, items: Iterable<T>, each: (T) -> Unit) {
        append(open)
        items.forEachIndexed { i, item ->
            if (i > 0) append(',')
            each(item)
        }
        append(close)
    }

    private fun StringBuilder.number(d: Double) {
        when {
            d.isNaN() || d.isInfinite() -> append("null")
            abs(d) < 1e12 -> append(Math.round(d * 10_000) / 10_000.0)
            else -> append(d)
        }
    }

    private fun StringBuilder.string(s: String) {
        append('"')
        for (c in s) {
            when {
                c == '"' -> append("\\\"")
                c == '\\' -> append("\\\\")
                c == '\n' -> append("\\n")
                c == '\r' -> append("\\r")
                c == '\t' -> append("\\t")
                c < ' ' -> append("\\u%04x".format(c.code))
                else -> append(c)
            }
        }
        append('"')
    }
}
