package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.util.zip.CRC32
import javax.imageio.ImageIO
import kotlin.random.Random
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class PngEncoderTest {
    private fun pixelsOf(png: ByteArray): IntArray {
        val image = ImageIO.read(ByteArrayInputStream(png))
        return image.getRGB(0, 0, image.width, image.height, null, 0, image.width).map { it and 0xffffff }.toIntArray()
    }

    /** ImageIO ignores chunk CRCs, so check them here: signature, then IHDR, IDAT..., IEND, each with the CRC32 of type+data, nothing after. */
    private fun assertWellFormedChunks(png: ByteArray) {
        val signature = byteArrayOf(0x89.toByte(), 'P'.code.toByte(), 'N'.code.toByte(), 'G'.code.toByte(), 13, 10, 26, 10)
        assertArrayEquals(signature, png.copyOfRange(0, 8))
        val input = DataInputStream(ByteArrayInputStream(png, 8, png.size - 8))
        val types = mutableListOf<String>()
        while (input.available() > 0) {
            val length = input.readInt()
            val typeAndData = ByteArray(4 + length).also(input::readFully)
            val crc = CRC32().apply { update(typeAndData) }
            assertEquals(crc.value.toInt(), input.readInt(), "CRC of chunk ${types.size}")
            types += String(typeAndData, 0, 4, Charsets.US_ASCII)
        }
        assertEquals("IHDR", types.first())
        assertEquals("IEND", types.last())
        assertEquals(setOf("IDAT"), types.drop(1).dropLast(1).toSet())
    }

    private fun imageIoPng(image: BufferedImage): ByteArray = ByteArrayOutputStream().also { ImageIO.write(image, "png", it) }.toByteArray()

    /** Random pixels, or few distinct colours in runs (closer to game frames), chosen by the seed. */
    private fun image(tc: TestCase): BufferedImage {
        val width = tc.draw(integers().min(1).max(80), "width")
        val height = tc.draw(integers().min(1).max(60), "height")
        val random = Random(tc.draw(integers(), "seed"))
        val palette = IntArray(random.nextInt(1, 6)) { random.nextInt(0x1000000) }
        val noisy = random.nextBoolean()
        val image = BufferedImage(width, height, BufferedImage.TYPE_INT_RGB)
        for (y in 0 until height) for (x in 0 until width) {
            image.setRGB(x, y, if (noisy) random.nextInt(0x1000000) else palette[(x / 7 + y / 5) % palette.size])
        }
        return image
    }

    @HegelTest
    fun decodesToTheSamePixelsAsTheImageIoPng(tc: TestCase) {
        val image = image(tc)
        val expected = image.getRGB(0, 0, image.width, image.height, null, 0, image.width).map { it and 0xffffff }.toIntArray()
        val png = PngEncoder.encode(image, tc.draw(integers().min(0).max(9), "level"))
        assertWellFormedChunks(png)
        assertArrayEquals(expected, pixelsOf(png))
        assertArrayEquals(pixelsOf(imageIoPng(image)), pixelsOf(png))
    }

    /** Large enough that the compressed stream crosses the encoder's 64 KiB deflate buffer more than once. */
    @Test
    fun aFullHdNoisyFrameRoundTrips() {
        val random = Random(7)
        val image = BufferedImage(1920, 1080, BufferedImage.TYPE_INT_RGB)
        val source = IntArray(1920 * 1080) { random.nextInt(0x1000000) }
        image.setRGB(0, 0, 1920, 1080, source, 0, 1920)
        val png = PngEncoder.encode(image)
        assertWellFormedChunks(png)
        assertArrayEquals(source, pixelsOf(png))
    }

    @Test
    fun refusesImagesItCannotReadDirectlyAndLevelsZlibLacks() {
        assertThrows<IllegalArgumentException> { PngEncoder.encode(BufferedImage(4, 4, BufferedImage.TYPE_INT_ARGB)) }
        assertThrows<IllegalArgumentException> { PngEncoder.encode(BufferedImage(4, 4, BufferedImage.TYPE_INT_RGB).getSubimage(1, 1, 2, 2)) }
        assertThrows<IllegalArgumentException> { PngEncoder.encode(BufferedImage(4, 4, BufferedImage.TYPE_INT_RGB), 10) }
    }
}
