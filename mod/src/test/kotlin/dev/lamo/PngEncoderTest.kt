package dev.lamo

import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.awt.image.BufferedImage
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import javax.imageio.ImageIO
import kotlin.random.Random

class PngEncoderTest {
    private fun pixelsOf(png: ByteArray): IntArray {
        val image = ImageIO.read(ByteArrayInputStream(png))
        return image.getRGB(0, 0, image.width, image.height, null, 0, image.width).map { it and 0xffffff }.toIntArray()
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
        assertArrayEquals(expected, pixelsOf(PngEncoder.encode(image)))
        assertArrayEquals(pixelsOf(imageIoPng(image)), pixelsOf(PngEncoder.encode(image)))
    }

    @Test
    fun refusesImagesItCannotReadDirectly() {
        assertThrows<IllegalArgumentException> { PngEncoder.encode(BufferedImage(4, 4, BufferedImage.TYPE_INT_ARGB)) }
        assertThrows<IllegalArgumentException> { PngEncoder.encode(BufferedImage(4, 4, BufferedImage.TYPE_INT_RGB).getSubimage(1, 1, 2, 2)) }
    }
}
