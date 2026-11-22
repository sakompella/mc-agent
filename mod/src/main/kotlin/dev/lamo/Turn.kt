package dev.lamo

/** What a look asks of the camera: a [Turn] by relative degrees, or an [Aim] at an absolute direction. */
sealed interface Look

/** A turn of the camera in degrees. Positive yaw turns right; positive pitch looks down. */
data class Turn(val yawDeg: Double, val pitchDeg: Double) : Look {
    init {
        require(yawDeg.isFinite()) { "yawDeg must be finite" }
        require(pitchDeg.isFinite()) { "pitchDeg must be finite" }
    }

    companion object {
        /** Degrees per unit of mouse input to `Entity.turn`. */
        private const val MOUSE_DEGREES = 0.15

        /**
         * Turns [player] by [look] as the mouse would, an [Aim] by the turn from the player's rotation at this moment, and answers the turn it made, measured
         * from its rotation before and after, so a turn the game clamps is reported as clamped; no turn without a player.
         */
        fun applied(look: Look, player: Turnable?): Turn {
            if (player == null) return Turn(0.0, 0.0)
            val yaw = player.yaw
            val pitch = player.pitch
            val turn =
                when (look) {
                    is Turn -> look
                    is Aim -> look.from(yaw, pitch)
                }
            player.turn(turn.yawDeg / MOUSE_DEGREES, turn.pitchDeg / MOUSE_DEGREES)
            return Turn(hundredths(player.yaw.toDouble() - yaw), hundredths(player.pitch.toDouble() - pitch))
        }

        /** The rotation is a float, so the raw difference carries float noise. */
        private fun hundredths(degrees: Double) = Math.round(degrees * 100) / 100.0
    }
}

/**
 * An absolute direction of the camera in degrees, with the signs of [CameraAngles]: [yawDeg] 0 facing south and positive turning right, [pitchDeg] positive
 * looking down.
 */
data class Aim(val yawDeg: Double, val pitchDeg: Double) : Look {
    init {
        require(yawDeg.isFinite()) { "yawDeg must be finite" }
        require(pitchDeg.isFinite()) { "pitchDeg must be finite" }
    }

    /** The turn from a rotation of [yaw] and [pitch] to this direction: yaw the shorter way round, pitch to this one clamped to -90..90. */
    fun from(yaw: Float, pitch: Float): Turn =
        Turn(
            (yawDeg - yaw + HALF_TURN_DEGREES).mod(FULL_TURN_DEGREES) - HALF_TURN_DEGREES,
            pitchDeg.coerceIn(-QUARTER_TURN_DEGREES, QUARTER_TURN_DEGREES) - pitch,
        )
}

/** The player as a look turns it: its rotation in degrees, and vanilla's `Entity.turn`, which takes mouse input. */
interface Turnable {
    val yaw: Float
    val pitch: Float

    fun turn(mouseYaw: Double, mousePitch: Double)
}
