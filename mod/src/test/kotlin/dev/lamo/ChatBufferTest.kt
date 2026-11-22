package dev.lamo

import dev.hegel.Generators.booleans
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.optional
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class ChatBufferTest {
    /** Few distinct texts, so identical messages are common. */
    private val texts = sampledFrom("hi", "hi", "ok", "")

    private class Added(val sender: String?, val own: Boolean, val text: String)

    private fun draw(tc: TestCase): List<Added> =
        tc.draw(lists(integers().min(0).max(40)).maxSize(120), "sizes").mapIndexed { i, n ->
            Added(if (n % 3 == 0) null else "p$i", n % 5 == 0, if (n % 7 == 0) "x".repeat(n) else "t$n")
        }

    @HegelTest
    fun everyArrivalGetsTheNextNumberAndAReadReturnsTheHeldOnesAfterTheCursor(tc: TestCase) {
        val capacity = tc.draw(integers().min(1).max(30), "capacity")
        val buffer = ChatBuffer("b", capacity)
        val added = tc.draw(lists(texts).maxSize(100), "texts")
        added.forEachIndexed { i, t -> assertEquals(i + 1L, buffer.add(null, false, t).seq) }
        val after = tc.draw(integers().min(0).max(120), "after").toLong()
        val read = buffer.read(after)
        val heldFrom = maxOf(1L, added.size - capacity + 1L)
        assertEquals("b", read.boot)
        assertEquals(added.size.toLong(), read.newest)
        assertEquals(if (added.isEmpty()) 1L else heldFrom, read.oldest)
        assertEquals((maxOf(after + 1, heldFrom)..added.size.toLong()).toList(), read.events.map { it.seq })
        read.events.forEach { assertEquals(added[(it.seq - 1).toInt()], it.text) }
    }

    @HegelTest
    fun identicalTextsAreSeparateEvents(tc: TestCase) {
        val buffer = ChatBuffer("b")
        val n = tc.draw(integers().min(2).max(50), "n")
        repeat(n) { buffer.add("p", false, "same") }
        assertEquals(n, buffer.read(0).events.size)
    }

    @HegelTest
    fun aReadNeverRemovesAnything(tc: TestCase) {
        val buffer = ChatBuffer("b", tc.draw(integers().min(1).max(30), "capacity"))
        val added = draw(tc)
        added.forEach { buffer.add(it.sender, it.own, it.text) }
        val first = buffer.read(0)
        repeat(tc.draw(integers().min(1).max(5), "reads")) { buffer.read(tc.draw(integers().min(0).max(130), "after").toLong()) }
        val again = buffer.read(0)
        assertEquals(first.events.map { it.seq to it.text }, again.events.map { it.seq to it.text })
        assertEquals(first.oldest, again.oldest)
    }

    @HegelTest
    fun aReaderGetsEveryEventOnceOrIsToldHowManyWereDropped(tc: TestCase) {
        val buffer = ChatBuffer("b", tc.draw(integers().min(1).max(12), "capacity"))
        val steps = tc.draw(lists(integers().min(0).max(6)).maxSize(60), "steps")
        var cursor = 0L
        var total = 0L
        var dropped = 0L
        val delivered = ArrayList<Long>()

        fun read() {
            val read = buffer.read(cursor)
            dropped += read.droppedAfter(cursor)
            delivered += read.events.map { it.seq }
            cursor = read.newest
        }

        for (step in steps) {
            if (step == 0) read() else repeat(step) { buffer.add(null, false, "m${++total}") }
        }
        read()
        assertEquals(delivered.distinct(), delivered)
        assertEquals(delivered, delivered.sorted())
        assertEquals(total, delivered.size + dropped)
    }

    @HegelTest
    fun theSenderAndOwnFlagAreKeptAsGiven(tc: TestCase) {
        val sender = tc.draw(optional(text().minSize(1).maxSize(16)), "sender").orElse(null)
        val own = tc.draw(booleans(), "own")
        val event = ChatBuffer("b").add(sender, own, "x")
        assertEquals(sender, event.sender)
        assertEquals(own, event.own)
    }

    @HegelTest
    fun textIsClippedToTheBoundWithoutSplittingACharacter(tc: TestCase) {
        val raw = tc.draw(text().maxSize(900), "text")
        val clipped = ChatBuffer("b").add(null, false, raw).text
        assertTrue(clipped.length <= ChatBuffer.MAX_TEXT)
        assertFalse(clipped.isNotEmpty() && Character.isHighSurrogate(clipped.last()))
        if (raw.length <= ChatBuffer.MAX_TEXT) assertEquals(raw, clipped) else assertTrue(clipped.endsWith("\u2026") && raw.startsWith(clipped.dropLast(1)))
    }

    @Test
    fun aNegativeCursorAndAnEmptyCapacityAreRefused() {
        assertThrows<IllegalArgumentException> { ChatBuffer("b").read(-1) }
        assertThrows<IllegalArgumentException> { ChatBuffer("b", 0) }
    }

    @Test
    fun anEmptyBufferHoldsNothingAndStartsAtOne() {
        val read = ChatBuffer("b").read(0)
        assertEquals(emptyList<Long>(), read.events.map { it.seq })
        assertEquals(1L, read.oldest)
        assertEquals(0L, read.newest)
    }
}
