package dev.lamo

/** One chat message as the client received it. [sender] is the player name from the message's sender profile, null for a system message. */
class ChatEvent(val seq: Long, val sender: String?, val own: Boolean, val text: String)

/**
 * What a read of the buffer returns: the events after the cursor, oldest first. [oldest] is the sequence number of the oldest event still held, or [newest] + 1
 * when none is held. Events from `after + 1` up to [oldest] - 1 were dropped, so a reader whose cursor is `after` has missed some when `oldest > after + 1`.
 */
class ChatRead(val boot: String, val oldest: Long, val newest: Long, val events: List<ChatEvent>) {
    fun droppedAfter(after: Long): Long = maxOf(0L, oldest - 1 - after)
}

/**
 * The chat messages the client received in this boot, in arrival order, numbered from 1. It keeps the newest [capacity]; a read never removes anything.
 * Sequence numbers restart at 1 with a new [boot], so a reader compares the boot before it trusts a cursor.
 */
class ChatBuffer(val boot: String, private val capacity: Int = DEFAULT_CAPACITY) {
    init {
        require(capacity > 0) { "capacity must be positive" }
    }

    private val held = ArrayDeque<ChatEvent>()
    private var newest = 0L

    @Synchronized
    fun add(sender: String?, own: Boolean, text: String): ChatEvent {
        val event = ChatEvent(++newest, sender, own, clip(text))
        held.addLast(event)
        if (held.size > capacity) held.removeFirst()
        return event
    }

    @Synchronized
    fun read(after: Long): ChatRead {
        require(after >= 0) { "after must not be negative" }
        return ChatRead(boot, held.firstOrNull()?.seq ?: (newest + 1), newest, held.filter { it.seq > after })
    }

    companion object {
        const val DEFAULT_CAPACITY = 256

        /** The longest text of one event. Longer text is cut and ends in an ellipsis; [clip] cuts to another [limit] the same way. */
        const val MAX_TEXT = 500

        fun clip(text: String, limit: Int = MAX_TEXT): String {
            if (text.length <= limit) return text
            val end = if (Character.isHighSurrogate(text[limit - 2])) limit - 2 else limit - 1
            return text.substring(0, end) + "\u2026"
        }
    }
}
