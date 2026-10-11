package dev.lamo

import com.google.gson.Gson
import net.jqwik.api.Arbitraries
import net.jqwik.api.Arbitrary
import net.jqwik.api.Combinators
import net.jqwik.api.ForAll
import net.jqwik.api.Property
import net.jqwik.api.Provide
import net.jqwik.api.constraints.DoubleRange
import net.jqwik.api.constraints.IntRange
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

class HeightGridTest {
    @Property
    fun theTurnIsAMultipleOfFifteenWithinFortyFive(@ForAll @DoubleRange(min = -10_000.0, max = 10_000.0) yaw: Double) {
        val turn = HeightGrid.turnDeg(yaw)
        assertTrue(turn in -45..45 && turn % 15 == 0, "turn $turn at yaw $yaw")
    }

    @Property
    fun onABlockAxisEachCellIsItsColumn(
        @ForAll @IntRange(min = -8, max = 8) quarters: Int,
        @ForAll @IntRange(min = -1000, max = 1000) x: Int,
        @ForAll @IntRange(min = -1000, max = 1000) z: Int,
    ) {
        val yaw = 90.0 * quarters
        val radians = Math.toRadians(yaw)
        // Minecraft's look vector at this yaw, and the view's right, which is the look turned a quarter clockwise seen from above.
        val forward = BlockColumn((-sin(radians)).roundToInt(), cos(radians).roundToInt())
        val right = BlockColumn((-cos(radians)).roundToInt(), (-sin(radians)).roundToInt())
        val cells = HeightGrid.cellColumns(BlockColumn(x, z), yaw)
        for ((row, r) in HeightGrid.LATERAL.withIndex()) {
            for ((col, d) in HeightGrid.AHEAD.withIndex()) {
                assertEquals(BlockColumn(x + d * forward.x + r * right.x, z + d * forward.z + r * right.z), cells[row][col], "row $r, $d ahead")
            }
        }
        assertEquals(0, HeightGrid.turnDeg(yaw))
    }

    @Test
    fun aViewTurnedRightOfTheAxisHasTheGridOnItsLeft() {
        assertEquals("grid turned 30° left of your view", HeightGrid.turnText(HeightGrid.turnDeg(30.0)))
        assertEquals("grid turned 15° right of your view", HeightGrid.turnText(HeightGrid.turnDeg(-100.0)))
        assertEquals("grid lined up with your view", HeightGrid.turnText(HeightGrid.turnDeg(-181.0)))
        assertEquals(BlockColumn(0, -1), HeightGrid.cellColumns(BlockColumn(0, 0), 170.0)[2][0])
    }

    private fun h(halves: Int?) = halves?.let(::HalfBlocks)

    @Test
    fun eachCellFormHasItsText() {
        assertEquals("0", HeightGrid.cellText(ColumnHeights(h(0), h(0))))
        assertEquals("+0.5", HeightGrid.cellText(ColumnHeights(h(1), h(1))))
        assertEquals("-6", HeightGrid.cellText(ColumnHeights(h(-12), h(-12))))
        assertEquals("-2..+1.5?", HeightGrid.cellText(ColumnHeights(h(-4), h(3))))
        assertEquals(">=+2?", HeightGrid.cellText(ColumnHeights(h(4), null)))
        assertEquals("<=-3.5?", HeightGrid.cellText(ColumnHeights(null, h(-7))))
        assertEquals("?", HeightGrid.cellText(ColumnHeights(null, null)))
        assertEquals("?", HeightGrid.cellText(null))
    }

    @Test
    fun boundsThatContradictEachOtherCannotBeMade() {
        assertThrows<IllegalArgumentException> { ColumnHeights(h(20), h(-4)) }
    }

    @Provide
    fun heights(): Arbitrary<ColumnHeights> {
        val level = Arbitraries.integers().between(-600, 600)
        return Combinators.combine(level, level, Arbitraries.integers().between(0, 3)).`as` { a, b, known ->
            ColumnHeights(h(minOf(a, b)).takeIf { known and 1 != 0 }, h(maxOf(a, b)).takeIf { known and 2 != 0 })
        }
    }

    @Property
    fun aCellIsAsciiHeightsOnly(@ForAll("heights") heights: ColumnHeights) {
        val text = HeightGrid.cellText(heights)
        assertTrue(CELL.matches(text), "cell text $text")
        assertEquals(heights.exact == null, text.endsWith("?"), "a ? marks exactly the cells without an exact height: $text")
    }

    @Test
    fun theWireHasExactlyTheseKeys() {
        val report = HeightGrid.report(mapOf(BlockColumn(0, 1) to ColumnHeights(h(0), h(0))), BlockColumn(0, 0), 12.0)
        val json = Gson().toJsonTree(report.wire()).asJsonObject
        assertEquals(setOf("turn", "rows"), json.keySet())
        assertEquals("grid turned 15° left of your view", json.get("turn").asString)
        assertEquals(listOf("?", "?", "?", "?", "?"), json.getAsJsonArray("rows")[0].asJsonArray.map { it.asString })
        assertEquals(listOf("0", "?", "?", "?", "?"), json.getAsJsonArray("rows")[2].asJsonArray.map { it.asString })
        assertEquals(setOf("turn", "rows"), HeightGridReport::class.java.declaredFields.map { it.name }.toSet())
    }

    @Test
    fun aGridIsFiveByFive() {
        assertThrows<IllegalArgumentException> { HeightGridReport("grid lined up with your view", List(5) { List(4) { "?" } }) }
        assertThrows<IllegalArgumentException> { HeightGridReport("grid lined up with your view", List(4) { List(5) { "?" } }) }
    }

    private companion object {
        private const val LEVEL = "(0|[+-](0\\.5|[1-9][0-9]*(\\.5)?))"
        val CELL = Regex("$LEVEL|$LEVEL\\.\\.$LEVEL\\?|>=$LEVEL\\?|<=$LEVEL\\?|\\?")
    }
}
