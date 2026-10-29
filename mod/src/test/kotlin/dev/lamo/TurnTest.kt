package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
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
        assertEquals(Turn(0.0, 0.0), Turn.applied(Aim(30.0, 10.0), null))
    }

    /** The degrees from [b] to [a] the shorter way round. */
    private fun yawGap(a: Double, b: Double) = Math.abs((a - b + 180.0).mod(360.0) - 180.0)

    @HegelTest
    fun anAimPointsTheCameraAtItsTargetFromAnyStart(tc: TestCase) {
        val player =
            Player(tc.draw(doubles().min(-10_000.0).max(10_000.0), "yaw before").toFloat(), tc.draw(doubles().min(-90.0).max(90.0), "pitch before").toFloat())
        val target = Aim(tc.draw(doubles().min(-180.0).max(180.0), "yaw target"), tc.draw(doubles().min(-90.0).max(90.0), "pitch target"))
        val turn = Turn.applied(target, player)
        val camera = CameraAngles.of(player.pitch, player.yaw)
        assertEquals(target.pitchDeg, camera.pitch, 0.1)
        assertTrue(yawGap(target.yawDeg, camera.yaw) <= 0.1, "camera yaw ${camera.yaw}, target ${target.yawDeg}")
        assertTrue(turn.yawDeg in -180.0..180.0, "turned ${turn.yawDeg} the long way round")
    }

    @Test
    fun anAimTurnsTheShorterWayRoundWhateverTurnsTheCameraHasMade() {
        assertEquals(Turn(20.0, 0.0), Turn.applied(Aim(-170.0, 0.0), Player(170f, 0f)))
        assertEquals(Turn(-20.0, 0.0), Turn.applied(Aim(170.0, 0.0), Player(-170f, 0f)))
        assertEquals(Turn(-10.0, 0.0), Turn.applied(Aim(0.0, 0.0), Player(3610f, 0f)))
        assertEquals(Turn(90.0, -30.0), Turn.applied(Aim(90.0, -30.0), Player(-720f, 0f)))
    }

    @Test
    fun anAimPastStraightDownOrUpStopsThere() {
        val player = Player(0f, 10f)
        assertEquals(Turn(0.0, 80.0), Turn.applied(Aim(0.0, 120.0), player))
        assertEquals(Turn(0.0, -180.0), Turn.applied(Aim(0.0, -400.0), player))
        assertEquals(-90f, player.pitch)
    }

    @Test
    fun anAimIsResolvedAgainstTheCameraWhenItIsAppliedNotWhenItWasAsked() {
        val player = Player(0f, 0f)
        val aim = Aim(45.0, 20.0)
        player.turn(-60.0 / 0.15, 30.0 / 0.15)
        assertEquals(Turn(105.0, -10.0), Turn.applied(aim, player))
        assertEquals(CameraAngles.of(20f, 45f), CameraAngles.of(player.pitch, player.yaw))
    }
}
