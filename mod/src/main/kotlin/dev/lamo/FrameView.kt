package dev.lamo

import kotlin.math.abs
import kotlin.math.min
import org.joml.Matrix4d
import org.joml.Matrix4dc
import org.joml.Vector4d

/**
 * One frame's own view, as the game drew it: where the camera was and the inverse of its projection times its view (relative to the camera position). Rays and
 * screen points come from that matrix, so view bobbing, hurt tilt and the portal warp are all in them.
 */
class FrameView(val camera: Vector3, private val inverse: Matrix4dc) {
    /** Where rays start: the centre of the projection, which is the camera moved by any translation in it, such as view bobbing's. */
    val eye: Vector3 = camera + ScreenRays.centre(inverse)

    /** The eye from the camera, as the rays' matrix places it. */
    private val centre = eye - camera

    private val clip: Matrix4dc by lazy { Matrix4d(inverse).invert() }

    /** The unit direction of the ray from [eye] through the screen point ([x], [y]) in normalized device coordinates. */
    fun direction(x: Double, y: Double): Vector3 = ScreenRays.direction(inverse, centre, x, y)

    /** Where [point] is on the screen, in normalized device coordinates, or null when it is behind the camera or off the screen. */
    fun onScreen(point: Vector3): Pair<Double, Double>? {
        val v = clip.transform(Vector4d(point.x - camera.x, point.y - camera.y, point.z - camera.z, 1.0))
        if (!(v.w > 0)) return null
        val x = v.x / v.w
        val y = v.y / v.w
        return if (abs(x) <= 1 && abs(y) <= 1) x to y else null
    }
}

/** How far the frame draws: the nearer of where the game's fog is complete and where render distance ends. */
object DrawnRange {
    /** Only so that a fog value that was never set cannot make a ray walk the whole world. */
    const val MAX = 1024.0

    fun blocks(fogEnd: Float, renderDistanceEnd: Float): Double = min(fogEnd.toDouble(), renderDistanceEnd.toDouble()).coerceIn(0.0, MAX)
}
