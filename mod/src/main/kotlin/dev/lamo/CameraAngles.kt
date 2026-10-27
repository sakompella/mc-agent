package dev.lamo

/**
 * Where a frame's camera points, in degrees to a tenth, with Minecraft's signs: [pitch] from -90 (straight up) to 90 (straight down),
 * [yaw] from -180 up to but not including 180, 0 facing south and positive turning right, so 90 faces west. ADR-0030 allows these two
 * numbers and no other facing.
 */
@ConsistentCopyVisibility
data class CameraAngles private constructor(val pitch: Double, val yaw: Double) {
    companion object {
        /** From the camera's rotation as the game keeps it: [xRot] within -90..90, [yRot] any number of turns. */
        fun of(xRot: Float, yRot: Float): CameraAngles {
            val yawTenths = Math.floorMod(Math.round(yRot * 10.0) + 1800, 3600) - 1800
            return CameraAngles(Math.round(xRot * 10.0) / 10.0, yawTenths / 10.0)
        }
    }
}
