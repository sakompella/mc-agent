package dev.lamo

/** A turn of the camera in degrees. Positive yaw turns right; positive pitch looks down. */
data class Turn(val yawDeg: Double, val pitchDeg: Double) {
    init {
        require(yawDeg.isFinite()) { "yawDeg must be finite" }
        require(pitchDeg.isFinite()) { "pitchDeg must be finite" }
    }

    companion object {
        /** Degrees per unit of mouse input to `Entity.turn`. */
        private const val MOUSE_DEGREES = 0.15

        /**
         * Turns [player] by [look] as the mouse would and answers the turn it made, measured from its rotation before and after, so a turn the game clamps is
         * reported as clamped; no turn without a player.
         */
        fun applied(look: Turn, player: Turnable?): Turn {
            if (player == null) return Turn(0.0, 0.0)
            val yaw = player.yaw
            val pitch = player.pitch
            player.turn(look.yawDeg / MOUSE_DEGREES, look.pitchDeg / MOUSE_DEGREES)
            return Turn(hundredths(player.yaw.toDouble() - yaw), hundredths(player.pitch.toDouble() - pitch))
        }

        /** The rotation is a float, so the raw difference carries float noise. */
        private fun hundredths(degrees: Double) = Math.round(degrees * 100) / 100.0
    }
}

/** The player as a look turns it: its rotation in degrees, and vanilla's `Entity.turn`, which takes mouse input. */
interface Turnable {
    val yaw: Float
    val pitch: Float

    fun turn(mouseYaw: Double, mousePitch: Double)
}
