package dev.clef.bridge

import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import kotlin.random.Random

class FramePixelsTest {
    @Test
    fun channelsAndRowsSurviveRandomImages() {
        val random = Random(42)
        repeat(200) {
            val width = random.nextInt(32) + 1
            val height = random.nextInt(32) + 1
            val rgba = random.nextBytes(width * height * 4)
            val result = FramePixels.rgbaBottomUp(rgba, width, height)
            for (output in result.indices) {
                val x = output % width
                val y = output / width
                val source = ((height - y - 1) * width + x) * 4
                assertEquals(rgba[source].toInt() and 255, result[output] ushr 16 and 255)
                assertEquals(rgba[source + 1].toInt() and 255, result[output] ushr 8 and 255)
                assertEquals(rgba[source + 2].toInt() and 255, result[output] and 255)
            }
        }
    }

    @Test
    fun ignoresAlphaAndRejectsTruncatedBuffers() {
        assertArrayEquals(intArrayOf(0xff8000), FramePixels.rgbaBottomUp(byteArrayOf(-1, -128, 0, 0), 1, 1))
        assertThrows<IllegalArgumentException> { FramePixels.rgbaBottomUp(ByteArray(3), 1, 1) }
        assertThrows<IllegalArgumentException> { FramePixels.rgbaBottomUp(ByteArray(0), 0, 1) }
    }
}
