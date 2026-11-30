package dev.lamo

import java.awt.image.BufferedImage
import java.awt.image.DataBufferInt
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.zip.CRC32
import java.util.zip.Deflater
import java.util.zip.DeflaterOutputStream

/**
 * Lossless PNG for the bridge's frames: 8-bit RGB, filter type None on every row, zlib level [LEVEL] unless a request picks another. ImageIO's PNG writer picks
 * a filter per row by trying all five and compresses at level 4. That took about 20 ms per 640x360 frame in a bare JVM and 40-55 ms inside the client on a
 * Linux server host's Xeon. This writes the same pixels in about half the time for about 6% more bytes.
 *
 * Level 1 is the default because a sweep of levels 0-9 and filters None/Sub/Up/Paeth on game frames found nothing better end to end: levels 2-9 and the other
 * filters cut at most 8% of the bytes for 1-14x the encode time, and stored (level 0) doubles the bytes, which then cost more in the upload to the model APIs
 * than the encode saves.
 */
internal object PngEncoder {
    const val LEVEL = 1
    private const val RGB_BYTES = 3
    private const val RED_SHIFT = 16
    private const val GREEN_SHIFT = 8
    private const val DEFLATE_BUFFER_BYTES = 1 shl 16

    /** IHDR after width and height: bit depth 8, colour type 2 (RGB), deflate, adaptive filtering, no interlace. */
    private val ihdrTail = byteArrayOf(8, 2, 0, 0, 0)

    private val signature = byteArrayOf(0x89.toByte(), 'P'.code.toByte(), 'N'.code.toByte(), 'G'.code.toByte(), 13, 10, 26, 10)

    /** [image] must be a whole TYPE_INT_RGB image (not a subimage), as made by `BufferedImage(w, h, TYPE_INT_RGB)`. */
    fun encode(image: BufferedImage, level: Int = LEVEL): ByteArray {
        require(level in 0..9) { "zlib level must be 0..9" }
        require(image.type == BufferedImage.TYPE_INT_RGB) { "PngEncoder takes TYPE_INT_RGB images" }
        val width = image.width
        val height = image.height
        val pixels = (image.raster.dataBuffer as DataBufferInt).data
        require(pixels.size == width * height) { "PngEncoder takes whole images, not subimages" }

        val rowBytes = 1 + RGB_BYTES * width
        val raw = ByteArray(rowBytes * height)
        for (y in 0 until height) {
            var o = y * rowBytes + 1 // the row's first byte is filter type 0, None
            for (x in 0 until width) {
                val p = pixels[y * width + x]
                raw[o] = (p ushr RED_SHIFT).toByte()
                raw[o + 1] = (p ushr GREEN_SHIFT).toByte()
                raw[o + 2] = p.toByte()
                o += RGB_BYTES
            }
        }

        val idat = ByteArrayOutputStream(raw.size / 3)
        val deflater = Deflater(level)
        try {
            DeflaterOutputStream(idat, deflater, DEFLATE_BUFFER_BYTES).use { it.write(raw) }
        } finally {
            deflater.end()
        }

        val header = ByteArrayOutputStream(13)
        DataOutputStream(header).apply {
            writeInt(width)
            writeInt(height)
            write(ihdrTail)
        }

        val png = ByteArrayOutputStream(idat.size() + 64)
        val out = DataOutputStream(png)
        out.write(signature)
        chunk(out, "IHDR", header.toByteArray())
        chunk(out, "IDAT", idat.toByteArray())
        chunk(out, "IEND", ByteArray(0))
        return png.toByteArray()
    }

    private fun chunk(out: DataOutputStream, type: String, data: ByteArray) {
        val typeBytes = type.toByteArray(Charsets.US_ASCII)
        val crc = CRC32()
        crc.update(typeBytes)
        crc.update(data)
        out.writeInt(data.size)
        out.write(typeBytes)
        out.write(data)
        out.writeInt(crc.value.toInt())
    }
}
