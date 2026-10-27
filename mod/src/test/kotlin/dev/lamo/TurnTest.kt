package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class TurnTest {
    /** A player turned as vanilla's `Entity.turn` turns one: float sums of 0.15° per mouse unit, pitch clamped to -90..90. */
    private class Player(override var yaw: Float, override var pitch: Float) : Turnable {
        override fun turn(mouseYaw: Double, mousePitch: Double) {
            yaw += mouseYaw.toFloat() * 0.15f
            pitch = (pitch + mousePitch.toFloat() * 0.15f).coerceIn(-90f, 90f)
        }
    }

    private fun hundredths(degrees: Double) = Math.round(degrees * 100) / 100.0

    @HegelTest
    fun aLookReportsTheTurnThePlayerMadeWithPitchStoppedAtStraightUpOrDown(tc: TestCase) {
        val yaw = tc.draw(doubles().min(-10_000.0).max(10_000.0), "yaw before").toFloat()
        val pitch = tc.draw(doubles().min(-90.0).max(90.0), "pitch before").toFloat()
        val asked =
            Turn(hundredths(tc.draw(doubles().min(-180.0).max(180.0), "yaw asked")), hundredths(tc.draw(doubles().min(-180.0).max(180.0), "pitch asked")))
        val turn = Turn.applied(asked, Player(yaw, pitch))
        assertEquals(asked.yawDeg, turn.yawDeg)
        assertEquals(hundredths((pitch + asked.pitchDeg).coerceIn(-90.0, 90.0) - pitch), turn.pitchDeg, 0.011)
    }

    @Test
    fun aTurnPastStraightDownOrUpIsReportedAsFarAsItWent() {
        assertEquals(Turn(10.0, 90.0), Turn.applied(Turn(10.0, 100.0), Player(0f, 0f)))
        assertEquals(Turn(0.0, -30.0), Turn.applied(Turn(0.0, -45.0), Player(0f, -60f)))
        assertEquals(Turn(0.0, 0.0), Turn.applied(Turn(0.0, 20.0), Player(0f, 90f)))
    }

    @Test
    fun withoutAPlayerNothingTurns() {
        assertEquals(Turn(0.0, 0.0), Turn.applied(Turn(30.0, 10.0), null))
    }
}
