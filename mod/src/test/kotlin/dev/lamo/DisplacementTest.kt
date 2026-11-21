package dev.lamo

import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class DisplacementTest {
    private fun hundredths(blocks: Double) = Math.round(blocks * 100)

    @HegelTest
    fun inBlockIsTheFeetModOneToAHundredth(tc: TestCase) {
        val x = tc.draw(doubles().min(-30_000_000.0).max(30_000_000.0), "x")
        val part = InBlock.of(Feet(x, 64.0, 0.0)).x
        assertTrue(part >= 0.0 && part <= 0.99, "in-block $part of $x")
        assertEquals(0L, Math.floorMod(hundredths(x) - hundredths(part), 100L), "in-block $part of $x")
    }

    /** Summed displacements give the whole blocks and the in-block parts the rest, as long as the summed rounding stays under half a block. */
    @HegelTest
    fun summedDisplacementsAndTheInBlockPartsRecoverWhereTheFeetWentToAHundredth(tc: TestCase) {
        val coordinate = doubles().min(-100_000.0).max(100_000.0)
        val step = doubles().min(-12.0).max(12.0)
        var feet = Feet(tc.draw(coordinate, "x"), tc.draw(coordinate, "y"), tc.draw(coordinate, "z"))
        val start = feet
        val moves =
            List(tc.draw(integers().min(1).max(9), "holds")) {
                val next = Feet(feet.x + tc.draw(step, "dx"), feet.y + tc.draw(step, "dy"), feet.z + tc.draw(step, "dz"))
                Displacement.between(feet, next).also { feet = next }
            }
        val from = InBlock.of(start)
        val to = InBlock.of(feet)
        fun recovered(summed: Double, from: Double, to: Double): Long {
            val part = hundredths(to) - hundredths(from)
            return Math.round((hundredths(summed) - part) / 100.0) * 100 + part
        }
        assertEquals(hundredths(feet.x) - hundredths(start.x), recovered(moves.sumOf { it.dx }, from.x, to.x))
        assertEquals(hundredths(feet.y) - hundredths(start.y), recovered(moves.sumOf { it.dy }, from.y, to.y))
        assertEquals(hundredths(feet.z) - hundredths(start.z), recovered(moves.sumOf { it.dz }, from.z, to.z))
    }

    @Test
    fun aDisplacementIsInTenthsAndAnInBlockPartJustBelowABlockReadsZero() {
        assertEquals(Displacement(1.3, 0.0, -2.0), Displacement.between(Feet(10.04, 64.0, 5.0), Feet(11.3, 64.02, 3.0)))
        assertEquals("0.7,0.0,0.0", InBlock.of(Feet(-0.3, 64.0, 12.996)).header)
    }

    @Test
    fun aPositionIsTheFeetFromTheMiddleOfTheSpawnBlockInTenths() {
        assertEquals("0.0,64.0,0.0", Position.of(Feet(10.5, 64.0, -20.5), 10, -21).header)
        assertEquals("2.5,70.3,3.0", Position.of(Feet(13.04, 70.26, -17.5), 10, -21).header)
        assertEquals("-12.3,-5.0,0.5", Position.of(Feet(-1.8, -5.0, 6.0), 10, 5).header)
    }
}
