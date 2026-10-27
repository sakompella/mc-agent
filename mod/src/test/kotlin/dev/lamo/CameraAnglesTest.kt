package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.abs
import kotlin.math.round

class CameraAnglesTest {
    private fun isTenths(degrees: Double) = abs(degrees * 10 - round(degrees * 10)) < 1e-6

    @HegelTest
    fun anglesAreTheCamerasRotationToATenthWithYawWithinOneTurn(tc: TestCase) {
        val xRot = tc.draw(doubles().min(-90.0).max(90.0), "xRot").toFloat()
        val yRot = tc.draw(doubles().min(-100_000.0).max(100_000.0), "yRot").toFloat()
        val angles = CameraAngles.of(xRot, yRot)
        assertTrue(angles.yaw >= -180.0 && angles.yaw < 180.0, "yaw ${angles.yaw}")
        assertTrue(angles.pitch in -90.0..90.0, "pitch ${angles.pitch}")
        assertTrue(isTenths(angles.yaw) && isTenths(angles.pitch), "$angles")
        assertEquals(xRot.toDouble(), angles.pitch, 0.0501)
        val off = (angles.yaw - yRot).mod(360.0)
        assertTrue(minOf(off, 360.0 - off) <= 0.0501, "yaw ${angles.yaw} for $yRot")
    }

    @Test
    fun yawIsMinecraftsWithZeroSouthAndNinetyWest() {
        assertEquals(CameraAngles.of(0f, 0f), CameraAngles.of(0f, 360f))
        assertEquals(90.0, CameraAngles.of(0f, 450f).yaw)
        assertEquals(-90.0, CameraAngles.of(0f, 270f).yaw)
        assertEquals(-180.0, CameraAngles.of(0f, 180f).yaw)
        assertEquals(-180.0, CameraAngles.of(0f, 179.96f).yaw)
        assertEquals(-12.3, CameraAngles.of(-12.34f, 0f).pitch)
        assertEquals("0.0", CameraAngles.of(-0.01f, -0.01f).yaw.toString())
    }
}
