package dev.lamo

private val FIXED_KEYS = setOf("tick", "ms", "player", "type")

/** One telemetry record. [player] is null for run markers. Field keys must not shadow the four fixed keys. */
internal data class Event(val tick: Long, val epochMs: Long, val player: String?, val type: String, val fields: Map<String, Any?>) {
    init {
        require(type.isNotBlank()) { "event type is required" }
        val reserved = fields.keys.firstOrNull { it in FIXED_KEYS }
        require(reserved == null) { "field key $reserved is reserved" }
    }
}
