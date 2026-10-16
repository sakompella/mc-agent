package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatLinesTest {
    private fun line(text: String, tick: Int, end: Boolean = true) = ChatLine(text, tick, end)

    @Test
    fun newestComesLastAndWrappedLinesRejoin() {
        val newestFirst = listOf(line("c", 30), line("b2", 20), line("b1", 20, end = false), line("a", 10))
        assertEquals(listOf("a", "b1b2", "c"), ChatLines.visible(newestFirst, 0, 10, focused = false, nowTick = 40))
    }

    @Test
    fun anUnfocusedChatFadesLinesAfterTwoHundredTicks() {
        val newestFirst = listOf(line("new", 100), line("old", 99))
        assertEquals(listOf("old", "new"), ChatLines.visible(newestFirst, 0, 10, focused = false, nowTick = 298))
        assertEquals(listOf("new"), ChatLines.visible(newestFirst, 0, 10, focused = false, nowTick = 299))
        assertEquals(listOf("old", "new"), ChatLines.visible(newestFirst, 0, 10, focused = true, nowTick = 10_000))
    }

    @Test
    fun scrollingSkipsTheNewestLines() {
        val newestFirst = listOf(line("3", 0), line("2", 0), line("1", 0), line("0", 0))
        assertEquals(listOf("0", "1"), ChatLines.visible(newestFirst, scroll = 2, linesPerPage = 10, focused = true, nowTick = 0))
        assertEquals(listOf("1", "2"), ChatLines.visible(newestFirst, scroll = 1, linesPerPage = 2, focused = true, nowTick = 0))
    }

    @Test
    fun noChatGivesNoLines() {
        assertEquals(emptyList<String>(), ChatLines.visible(emptyList(), 0, 10, focused = true, nowTick = 0))
    }

    private val chats = lists(
        composite<ChatLine> { tc: TestCase -> ChatLine(tc.draw(fromRegex("[A-Za-z]{1,8}")), tc.draw(integers().min(0).max(500)), tc.draw(booleans())) },
    ).maxSize(40)

    @HegelTest
    fun focusedChatShowsEveryDrawnCharacterOnce(tc: TestCase) {
        val chat = tc.draw(chats, "chat")
        val scroll = tc.draw(integers().min(0).max(45), "scroll")
        val perPage = tc.draw(integers().min(1).max(20), "perPage")
        val drawn = chat.drop(scroll).take(perPage).reversed()
        val shown = ChatLines.visible(chat, scroll, perPage, focused = true, nowTick = 0)
        assertEquals(drawn.joinToString("") { it.text }, shown.joinToString(""))
    }

    @HegelTest
    fun fadingOnlyRemovesLines(tc: TestCase) {
        val chat = tc.draw(chats, "chat")
        val pageLines = chat.take(20)
        // Half the time the clock is set against one drawn line's age, around the fade, where a line is on the edge of being dropped.
        val now = if (pageLines.isNotEmpty() && tc.draw(booleans(), "againstALine")) {
            pageLines[tc.draw(integers().min(0).max(pageLines.size - 1), "line")].addedTick + ChatLines.FADE_TICKS + tc.draw(integers().min(-2).max(2), "nudge")
        } else {
            tc.draw(integers().min(0).max(800), "now")
        }
        val focused = ChatLines.visible(chat, 0, 20, focused = true, nowTick = now).joinToString("")
        val unfocused = ChatLines.visible(chat, 0, 20, focused = false, nowTick = now).joinToString("")
        assertTrue(unfocused.length <= focused.length)
        assertEquals(pageLines.filter { now - it.addedTick < ChatLines.FADE_TICKS }.sumOf { it.text.length }, unfocused.length)
    }
}
