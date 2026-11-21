package dev.lamo

/**
 * The arrow vanilla drew beside a caption: `<` when the sound is to the left, `>` to the right. Vanilla draws none for a sound ahead or exactly to the side.
 */
enum class SubtitleCue(val wire: String) {
    LEFT("left"),
    RIGHT("right"),
}

/** One caption row as the subtitle overlay drew it: the text it showed and the arrow beside it, if any. */
data class SubtitleRow(val text: String, val cue: SubtitleCue?) {
    fun wire(): Map<String, Any> = buildMap {
        put("text", text)
        cue?.let { put("cue", it.wire) }
    }
}

/** The rows one frame drew, as they changed from the frame before: [seq] numbers the changes from 1. An empty list is a frame that drew none. */
class SubtitleEvent(val seq: Long, val rows: List<SubtitleRow>) {
    fun wire(): Map<String, Any> = mapOf("seq" to seq, "rows" to rows.map { it.wire() })
}

/** What a read of the buffer returns, as for chat ([ChatRead]): the events after the cursor, and [oldest] and [newest] to tell whether some were dropped. */
class SubtitleRead(val boot: String, val oldest: Long, val newest: Long, val events: List<SubtitleEvent>) {
    /** What GET /subtitles may say. The whole allow-list: a row has its text and, when vanilla drew an arrow, its cue. */
    fun wire(): Map<String, Any> = mapOf("boot" to boot, "oldest" to oldest, "newest" to newest, "events" to events.map { it.wire() })
}

/**
 * The caption rows the client drew, kept as changes: [frame] takes the rows of one drawn frame and records an event only when they differ from the frame
 * before's. Like [ChatBuffer] it keeps the newest [capacity] events, numbers them from 1 within a [boot], and a read removes nothing.
 */
class SubtitleBuffer(val boot: String, private val capacity: Int = DEFAULT_CAPACITY) {
    init {
        require(capacity > 0) { "capacity must be positive" }
    }

    private val held = ArrayDeque<SubtitleEvent>()
    private var newest = 0L
    private var shown = emptyList<SubtitleRow>()

    @Synchronized
    fun frame(drawn: List<SubtitleRow>) {
        val rows = drawn.takeLast(MAX_ROWS).map { it.copy(text = ChatBuffer.clip(it.text)) }
        if (rows == shown) return
        shown = rows
        held.addLast(SubtitleEvent(++newest, rows))
        if (held.size > capacity) held.removeFirst()
    }

    @Synchronized
    fun read(after: Long): SubtitleRead {
        require(after >= 0) { "after must not be negative" }
        return SubtitleRead(boot, held.firstOrNull()?.seq ?: (newest + 1), newest, held.filter { it.seq > after })
    }

    companion object {
        const val DEFAULT_CAPACITY = 64

        /** The most rows one event holds: the topmost, which vanilla stacks the newest sounds at. */
        const val MAX_ROWS = 8
    }
}
