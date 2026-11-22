package dev.lamo

import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonPrimitive
import kotlin.math.abs

internal object Json {
    /** Numbers below this are rounded to four decimals; larger ones are written as they are. */
    private const val ROUNDABLE_BELOW = 1e12
    private const val ROUNDING_STEPS = 10_000.0

    private val gson = GsonBuilder().serializeNulls().disableHtmlEscaping().create()

    fun line(event: Event): String =
        of(
            linkedMapOf(
                "tick" to event.tick,
                "ms" to event.epochMs,
                "player" to event.player,
                "type" to event.type,
            ) + event.fields
        )

    fun of(obj: Map<String, Any?>): String = gson.toJson(value(obj))

    private fun value(v: Any?): JsonElement =
        when (v) {
            null -> JsonNull.INSTANCE
            is Boolean -> JsonPrimitive(v)
            is Double -> number(v)
            is Float -> number(v.toDouble())
            is Number -> JsonPrimitive(v)
            is Map<*, *> -> JsonObject().apply { for ((key, item) in v) add(key.toString(), value(item)) }
            is Iterable<*> -> JsonArray().apply { for (item in v) add(value(item)) }
            else -> JsonPrimitive(v.toString())
        }

    private fun number(d: Double): JsonElement =
        when {
            !d.isFinite() -> JsonNull.INSTANCE
            abs(d) < ROUNDABLE_BELOW -> JsonPrimitive(Math.round(d * ROUNDING_STEPS) / ROUNDING_STEPS)
            else -> JsonPrimitive(d)
        }
}
