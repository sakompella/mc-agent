package dev.lamo

/** Conservative GUI-space bounds, after vanilla's GUI scale and pose transforms. Edges count as covered. */
data class ScreenRect(val left: Double, val top: Double, val right: Double, val bottom: Double) {
    fun contains(x: Double, y: Double) = x >= left && x <= right && y >= top && y <= bottom

    fun coversScreen(width: Int, height: Int) = left <= 0 && top <= 0 && right >= width && bottom >= height
}

/** Drops screen samples before casting, so covered points supply neither hits nor empty-space evidence. */
class ScreenMask(val width: Int, val height: Int, val rectangles: List<ScreenRect>, val fullScreen: Boolean = false) {
    fun covers(point: Pair<Double, Double>): Boolean {
        val x = (point.first + 1) * width / 2.0
        val y = (1 - point.second) * height / 2.0
        if (fullScreen) return true
        for (i in rectangles.indices) if (rectangles[i].contains(x, y)) return true
        return false
    }
}

/** Collects one frame's GUI masks. Known translucent tints leave the world readable and do not count as occluders. */
class ScreenOcclusion {
    private val rectangles = ArrayList<ScreenRect>()
    private var tintDepth = 0
    var fullScreen = false
        private set

    fun reset() {
        rectangles.clear()
        tintDepth = 0
        fullScreen = false
    }

    fun beginTint() {
        tintDepth += 1
    }

    fun endTint() {
        tintDepth = (tintDepth - 1).coerceAtLeast(0)
    }

    fun opaqueOverlay() {
        fullScreen = true
    }

    fun portal(intensity: Float) {
        // At 0.8 vanilla's transformed overlay alpha exceeds one half. Lower intensities remain a readable tint.
        if (intensity >= OPAQUE_PORTAL_INTENSITY) opaqueOverlay()
    }

    fun gui(rect: ScreenRect, width: Int, height: Int) {
        if (tintDepth > 0 || fullScreen) return
        if (rect.coversScreen(width, height) || rectangles.size >= MAX_RECTANGLES) {
            opaqueOverlay()
        } else {
            rectangles.add(ScreenRect(rect.left - 1, rect.top - 1, rect.right + 1, rect.bottom + 1))
        }
    }

    fun hand(bounds: ScreenRect) {
        rectangles.add(bounds)
    }

    fun fire(width: Int, height: Int) {
        rectangles.add(ScreenRect(0.0, height * FIRE_TOP, width.toDouble(), height.toDouble()))
    }

    fun mask(width: Int, height: Int) = ScreenMask(width, height, rectangles, fullScreen)

    private companion object {
        const val OPAQUE_PORTAL_INTENSITY = 0.8f
        const val MAX_RECTANGLES = 4096

        /** The fire overlay covers the screen from this fraction of its height down. */
        const val FIRE_TOP = 0.4
    }
}
