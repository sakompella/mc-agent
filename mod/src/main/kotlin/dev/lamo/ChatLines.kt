package dev.lamo

/** One wrapped line of the chat component, as the game stores it. [endOfEntry] marks the last line of a message. */
class ChatLine(val text: String, val addedTick: Int, val endOfEntry: Boolean)

/** Picks the chat lines the game draws and joins wrapped lines back into messages. */
object ChatLines {
    /** The game draws an unfocused line while its age is under this many GUI ticks. */
    const val FADE_TICKS = 200

    /**
     * [newestFirst] is the game's own order. [scroll] lines are skipped from the newest end, then at most
     * [linesPerPage] are shown, as in ChatComponent.forEachLine. An unfocused chat also drops lines older than
     * [FADE_TICKS]. Returns messages in reading order, newest last.
     */
    fun visible(newestFirst: List<ChatLine>, scroll: Int, linesPerPage: Int, focused: Boolean, nowTick: Int): List<String> {
        val count = minOf(newestFirst.size - scroll, linesPerPage)
        val shown = (count - 1 downTo 0)
            .map { newestFirst[it + scroll] }
            .filter { focused || nowTick - it.addedTick < FADE_TICKS }
        return joinWrapped(shown)
    }

    private fun joinWrapped(oldestFirst: List<ChatLine>): List<String> {
        val messages = ArrayList<String>()
        val open = StringBuilder()
        for (line in oldestFirst) {
            open.append(line.text)
            if (line.endOfEntry) {
                messages.add(open.toString())
                open.setLength(0)
            }
        }
        if (open.isNotEmpty()) messages.add(open.toString())
        return messages
    }
}
