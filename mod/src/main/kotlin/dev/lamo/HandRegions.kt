package dev.lamo

import org.joml.Matrix4dc
import org.joml.Vector4d

/** Projects one submitted model's box. The matrix includes the hand projection, model-view, bob and swing. */
object HandRegions {
    private const val MARGIN = 0.02

    fun project(box: Box, clipFromModel: Matrix4dc, width: Int, height: Int): ScreenRect {
        var left = Double.POSITIVE_INFINITY
        var top = Double.POSITIVE_INFINITY
        var right = Double.NEGATIVE_INFINITY
        var bottom = Double.NEGATIVE_INFINITY
        for (x in listOf(box.minX, box.maxX)) for (y in listOf(box.minY, box.maxY)) for (z in listOf(box.minZ, box.maxZ)) {
            val clip = clipFromModel.transform(Vector4d(x, y, z, 1.0))
            // A near-plane crossing can project beyond any corner. Withhold rather than under-mask that frame.
            if (!clip.isFinite || clip.w <= 0 || clip.z < -clip.w) return ScreenRect(0.0, 0.0, width.toDouble(), height.toDouble())
            val sx = (clip.x / clip.w + 1) * width / 2
            val sy = (1 - clip.y / clip.w) * height / 2
            left = minOf(left, sx)
            right = maxOf(right, sx)
            top = minOf(top, sy)
            bottom = maxOf(bottom, sy)
        }
        return ScreenRect(left - width * MARGIN, top - height * MARGIN, right + width * MARGIN, bottom + height * MARGIN)
    }
}
