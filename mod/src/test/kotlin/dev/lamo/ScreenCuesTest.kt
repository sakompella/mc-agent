package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ScreenCuesTest {
    @Test
    fun `the wire is the whole allow-list, and a frame that drew nothing says nothing`() {
        val everything =
            ScreenCuesReport(
                crack = 4,
                attack = AttackCue(AttackCue.Where.CROSSHAIR, 5),
                overlays = setOf(Overlay.WATER, Overlay.FIRE),
                furnace = FurnaceCue(6, 3),
                actionBar = "Sleeping",
                title = "Welcome",
                subtitle = "to the end",
            )
        assertEquals(
            mapOf(
                "crack" to 4,
                "attack" to mapOf("where" to "crosshair", "eighths" to 5),
                "overlays" to listOf("fire", "water"),
                "furnace" to mapOf("flame" to 6, "arrow" to 3),
                "action_bar" to "Sleeping",
                "title" to "Welcome",
                "subtitle" to "to the end",
            ),
            everything.wire(),
        )
        assertEquals(emptyMap<String, Any>(), ScreenCuesReport(null, null, emptySet(), null, null, null, null).wire())
        assertEquals(setOf("arrow"), FurnaceCue(null, 2).wire().keys)
        assertThrows(IllegalArgumentException::class.java) { ScreenCuesReport(10, null, emptySet(), null, null, null, null) }
        assertThrows(IllegalArgumentException::class.java) { ScreenCuesReport(null, null, emptySet(), null, "x".repeat(Cues.MAX_TEXT + 1), null, null) }
        assertThrows(IllegalArgumentException::class.java) { FurnaceCue(0, null) }
    }

    @HegelTest
    fun `a drawn share is an eighth that never falls as the drawn part grows`(tc: TestCase) {
        val whole = tc.draw(integers().min(1).max(64), "whole")
        val a = tc.draw(integers().min(0).max(whole), "a")
        val b = tc.draw(integers().min(a).max(whole), "b")
        assertTrue(Cues.eighths(a, whole) in 0..Cues.EIGHTHS)
        assertTrue(Cues.eighths(a, whole) <= Cues.eighths(b, whole))
        assertEquals(0, Cues.eighths(0, whole))
        assertEquals(Cues.EIGHTHS, Cues.eighths(whole, whole))
    }

    @Test
    fun `the furnace shows a flame only while lit and an arrow only once it has started`() {
        assertNull(FurnaceCue.drawn(lit = false, litProgress = 0.9f, burnProgress = 0f))
        assertNull(FurnaceCue.drawn(lit = false, litProgress = 0f, burnProgress = 0f))
        val burning = FurnaceCue.drawn(lit = true, litProgress = 0f, burnProgress = 0f)!!
        assertEquals(1, burning.flame)
        assertNull(burning.arrow)
        val cooking = FurnaceCue.drawn(lit = true, litProgress = 1f, burnProgress = 0.5f)!!
        assertEquals(Cues.EIGHTHS, cooking.flame)
        assertEquals(4, cooking.arrow)
        assertEquals(1, FurnaceCue.drawn(lit = false, litProgress = 0f, burnProgress = 0.01f)!!.arrow)
        assertNull(FurnaceCue.drawn(lit = false, litProgress = 0f, burnProgress = 0.01f)!!.flame)
    }

    @Test
    fun `a crack counts only where an overlay was drawn, and not after the frame is over`() {
        val draws = CueDraws()
        draws.crackDrawn(42L, 3)
        draws.crackDrawn(43L, 9)
        draws.crackDrawn(44L, 10)
        assertEquals(3, draws.crackAt(42L))
        assertEquals(9, draws.crackAt(43L))
        assertNull(draws.crackAt(44L))
        assertNull(draws.crackAt(7L))
        draws.reset()
        assertNull(draws.crackAt(42L))
    }

    @Test
    fun `the attack indicator is the drawn part of its progress sprite and nothing else is`() {
        val draws = CueDraws()
        draws.spriteDrawn("hud/heart/full", 9, 9, 9, 9)
        assertNull(draws.attack)
        draws.spriteDrawn(CueDraws.CROSSHAIR_ATTACK, 16, 4, 8, 4)
        assertEquals(AttackCue.Where.CROSSHAIR, draws.attack?.where)
        assertEquals(4, draws.attack?.eighths)
        draws.spriteDrawn(CueDraws.HOTBAR_ATTACK, 18, 18, 18, 9)
        assertEquals(AttackCue.Where.HOTBAR, draws.attack?.where)
        assertEquals(4, draws.attack?.eighths)
        draws.reset()
        assertNull(draws.attack)
    }

    @Test
    fun `frost under a tenth of full is too faint to make out, and any other texture is not an overlay`() {
        val draws = CueDraws()
        draws.textureOverlayDrawn(CueDraws.POWDER_SNOW, 0.05f)
        draws.textureOverlayDrawn("textures/misc/pumpkinblur.png", 1f)
        assertTrue(draws.overlays.isEmpty())
        draws.textureOverlayDrawn(CueDraws.POWDER_SNOW, 0.1f)
        assertEquals(setOf(Overlay.POWDER_SNOW), draws.overlays)
        draws.overlayDrawn(Overlay.FIRE)
        draws.reset()
        assertTrue(draws.overlays.isEmpty())
    }

    @Test
    fun `text is one line, cut like chat, and blank text is nothing`() {
        assertEquals("Day 3 begins", Cues.text("  Day 3\n\u00a7 begins "))
        assertNull(Cues.text(" \n\t"))
        val cut = Cues.text("x".repeat(500))!!
        assertEquals(Cues.MAX_TEXT, cut.length)
        assertTrue(cut.endsWith("\u2026"))
    }

    @HegelTest
    fun `any text comes out short, on one line and without section signs`(tc: TestCase) {
        val out = Cues.text(tc.draw(text().maxSize(400), "raw")) ?: return
        assertTrue(out.length <= Cues.MAX_TEXT)
        assertTrue(out.none { it.isISOControl() || it == '\u00a7' || it == '\n' })
        assertEquals(out, out.trim())
    }
}
