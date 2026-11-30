package dev.lamo

import java.awt.image.BufferedImage
import java.awt.image.DataBufferInt
import java.awt.image.DirectColorModel
import java.awt.image.Raster

/** Converts bottom-up GL RGBA bytes to top-down RGB pixels. */
internal object FramePixels {
    const val BYTES_PER_PIXEL = 4
    private const val BYTE_MASK = 0xFF
    private const val RED_SHIFT = 16
    private const val GREEN_SHIFT = 8
    private const val RGB_MASK = 0xFFFFFF
    private const val RGB_BITS = 24
    private val rgbMasks = intArrayOf(0xff0000, 0xff00, 0xff)

    fun rgbaBottomUp(pixels: ByteArray, width: Int, height: Int): IntArray {
        require(width >= 1 && height >= 1 && width.toLong() * height * BYTES_PER_PIXEL == pixels.size.toLong()) { "Invalid RGBA image dimensions" }
        val rgb = IntArray(width * height)
        for (y in 0 until height) for (x in 0 until width) {
            val offset = (x + y * width) * BYTES_PER_PIXEL
            rgb[x + (height - 1 - y) * width] =
                (pixels[offset].toInt() and BYTE_MASK shl RED_SHIFT) or
                    (pixels[offset + 1].toInt() and BYTE_MASK shl GREEN_SHIFT) or
                    (pixels[offset + 2].toInt() and BYTE_MASK)
        }
        return rgb
    }

    /**
     * A TYPE_INT_RGB image backed by [rgb] itself, which the caller must not change afterwards. Any alpha in the top byte is cleared in place, so the array
     * holds what `setRGB` would have stored. `setRGB` would copy every pixel through the colour model, which took 6 ms per 854x480 frame on a Linux host for
     * the same pixels.
     */
    fun image(rgb: IntArray, width: Int, height: Int): BufferedImage {
        require(width >= 1 && height >= 1 && rgb.size == width * height) { "Invalid RGB image dimensions" }
        for (i in rgb.indices) rgb[i] = rgb[i] and RGB_MASK
        val raster = Raster.createPackedRaster(DataBufferInt(rgb, rgb.size), width, height, width, rgbMasks, null)
        return BufferedImage(DirectColorModel(RGB_BITS, rgbMasks[0], rgbMasks[1], rgbMasks[2]), raster, false, null)
    }
}
