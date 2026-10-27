package dev.lamo

import java.awt.RenderingHints
import java.awt.image.BufferedImage
import java.awt.image.DataBufferInt
import kotlin.random.Random
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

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

    /**
     * The bridge scales the frame with Java2D, so the new image must scale to exactly what the `setRGB` copy scaled to. The pixels carry random alpha, as the
     * Vulkan path's `NativeImage.getPixels` ARGB does; the GL path's have none.
     */
    @Test
    fun theImageHoldsScalesAndEncodesLikeASetRgbCopy() {
        val random = Random(9)
        repeat(20) {
            val width = random.nextInt(1, 120)
            val height = random.nextInt(1, 90)
            val rgb = IntArray(width * height) { random.nextInt() }
            val copy = BufferedImage(width, height, BufferedImage.TYPE_INT_RGB).also { it.setRGB(0, 0, width, height, rgb, 0, width) }
            val shared = FramePixels.image(rgb.copyOf(), width, height)
            assertEquals(BufferedImage.TYPE_INT_RGB, shared.type)
            assertArrayEquals((copy.raster.dataBuffer as DataBufferInt).data, (shared.raster.dataBuffer as DataBufferInt).data)
            val scaleTo = random.nextInt(1, 100) to random.nextInt(1, 80)
            assertArrayEquals(PngEncoder.encode(scaled(copy, scaleTo)), PngEncoder.encode(scaled(shared, scaleTo)))
        }
        assertThrows<IllegalArgumentException> { FramePixels.image(IntArray(5), 2, 2) }
    }

    private fun scaled(source: BufferedImage, size: Pair<Int, Int>): BufferedImage {
        val out = BufferedImage(size.first, size.second, BufferedImage.TYPE_INT_RGB)
        val graphics = out.createGraphics()
        graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
        graphics.drawImage(source, 0, 0, size.first, size.second, null)
        graphics.dispose()
        return out
    }

    @Test
    fun ignoresAlphaAndRejectsTruncatedBuffers() {
        assertArrayEquals(intArrayOf(0xff8000), FramePixels.rgbaBottomUp(byteArrayOf(-1, -128, 0, 0), 1, 1))
        assertThrows<IllegalArgumentException> { FramePixels.rgbaBottomUp(ByteArray(3), 1, 1) }
        assertThrows<IllegalArgumentException> { FramePixels.rgbaBottomUp(ByteArray(0), 0, 1) }
    }
}
