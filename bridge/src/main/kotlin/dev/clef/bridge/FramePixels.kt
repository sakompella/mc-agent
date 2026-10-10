package dev.clef.bridge

/** Converts bottom-up GL RGBA bytes to top-down RGB pixels. */
internal object FramePixels {
    fun rgbaBottomUp(pixels: ByteArray, width: Int, height: Int): IntArray {
        require(width >= 1 && height >= 1 && width.toLong() * height * 4 == pixels.size.toLong()) { "Invalid RGBA image dimensions" }
        val rgb = IntArray(width * height)
        for (y in 0 until height) for (x in 0 until width) {
            val offset = (x + y * width) * 4
            rgb[x + (height - 1 - y) * width] = (pixels[offset].toInt() and 255 shl 16) or
                (pixels[offset + 1].toInt() and 255 shl 8) or (pixels[offset + 2].toInt() and 255)
        }
        return rgb
    }
}
