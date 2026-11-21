package dev.lamo

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class SubtitleBufferTest {
    private val groans = SubtitleRow("Zombie groans", SubtitleCue.LEFT)
    private val water = SubtitleRow("Water flows", null)

    @Test
    fun `an event is recorded only when the rows differ from the frame before, an empty frame included once rows were shown`() {
        val buffer = SubtitleBuffer("b")
        buffer.frame(emptyList())
        buffer.frame(listOf(groans))
        buffer.frame(listOf(groans))
        buffer.frame(listOf(groans, water))
        buffer.frame(emptyList())
        buffer.frame(emptyList())
        val read = buffer.read(0)
        assertEquals(listOf(1L, 2L, 3L), read.events.map { it.seq })
        assertEquals(listOf(listOf(groans), listOf(groans, water), emptyList()), read.events.map { it.rows })
    }

    @Test
    fun `a changed arrow on the same text is a change`() {
        val buffer = SubtitleBuffer("b")
        buffer.frame(listOf(groans))
        buffer.frame(listOf(groans.copy(cue = SubtitleCue.RIGHT)))
        assertEquals(2, buffer.read(0).events.size)
    }

    @Test
    fun `a read after the cursor returns the later events, and dropped ones show as oldest past the cursor`() {
        val buffer = SubtitleBuffer("b", capacity = 2)
        repeat(5) { buffer.frame(listOf(SubtitleRow("sound $it", null))) }
        val read = buffer.read(1)
        assertEquals(listOf(4L, 5L), read.events.map { it.seq })
        assertEquals(4L, read.oldest)
        assertEquals(5L, read.newest)
        assertEquals(1L, SubtitleBuffer("b").read(0).oldest)
    }

    @Test
    fun `an event holds at most the topmost eight rows, each clipped`() {
        val buffer = SubtitleBuffer("b")
        buffer.frame((1..12).map { SubtitleRow("row $it", null) } + SubtitleRow("x".repeat(900), null))
        val rows = buffer.read(0).events.single().rows
        assertEquals(SubtitleBuffer.MAX_ROWS, rows.size)
        assertTrue(rows.all { it.text.length <= ChatBuffer.MAX_TEXT })
        assertEquals("row 6", rows.first().text)
    }

    @Test
    fun `the wire carries only the boot, the numbers, the sequence, the text and the cue when there is one`() {
        val buffer = SubtitleBuffer("boot-1")
        buffer.frame(listOf(groans, water))
        assertEquals(
            mapOf(
                "boot" to "boot-1",
                "oldest" to 1L,
                "newest" to 1L,
                "events" to listOf(mapOf("seq" to 1L, "rows" to listOf(mapOf("text" to "Zombie groans", "cue" to "left"), mapOf("text" to "Water flows")))),
            ),
            buffer.read(0).wire(),
        )
    }
}
