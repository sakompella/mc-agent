package dev.lamo

import net.jqwik.api.Arbitraries
import net.jqwik.api.Arbitrary
import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.Provide
import net.jqwik.api.constraints.IntRange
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

    @Provide
    fun chats(): Arbitrary<List<ChatLine>> = Arbitraries.integers().between(0, 500).flatMap { tick ->
        Arbitraries.strings().alpha().ofMinLength(1).ofMaxLength(8).flatMap { text ->
            Arbitraries.of(true, false).map { end -> ChatLine(text, tick, end) }
        }
    }.list().ofMaxSize(40)

    @Property
    fun focusedChatShowsEveryDrawnCharacterOnce(
        @ForAll("chats") chat: List<ChatLine>,
        @ForAll @IntRange(min = 0, max = 45) scroll: Int,
        @ForAll @IntRange(min = 1, max = 20) perPage: Int,
    ) {
        val drawn = chat.drop(scroll).take(perPage).reversed()
        val shown = ChatLines.visible(chat, scroll, perPage, focused = true, nowTick = 0)
        assertEquals(drawn.joinToString("") { it.text }, shown.joinToString(""))
    }

    @Property
    fun fadingOnlyRemovesLines(
        @ForAll("chats") chat: List<ChatLine>,
        @ForAll @IntRange(min = 0, max = 800) now: Int,
    ) {
        val focused = ChatLines.visible(chat, 0, 20, focused = true, nowTick = now).joinToString("")
        val unfocused = ChatLines.visible(chat, 0, 20, focused = false, nowTick = now).joinToString("")
        assertTrue(unfocused.length <= focused.length)
        assertTrue(chat.take(20).filter { now - it.addedTick < ChatLines.FADE_TICKS }.sumOf { it.text.length } == unfocused.length)
    }
}
