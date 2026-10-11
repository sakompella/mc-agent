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

    @Test
    fun eachCellFormHasItsText() {
        assertEquals("0", HeightGrid.cellText(ColumnHeights(0, null, null)))
        assertEquals("+1", HeightGrid.cellText(ColumnHeights(1, -3, 4)))
        assertEquals("-6", HeightGrid.cellText(ColumnHeights(-6, null, null)))
        assertEquals("+2", HeightGrid.cellText(ColumnHeights(null, 2, 2)))
        assertEquals("-2..+1?", HeightGrid.cellText(ColumnHeights(null, -2, 1)))
        assertEquals("0..+1?", HeightGrid.cellText(ColumnHeights(null, 1, 0)))
        assertEquals(">=+2?", HeightGrid.cellText(ColumnHeights(null, 2, null)))
        assertEquals("<=-3?", HeightGrid.cellText(ColumnHeights(null, null, -3)))
        assertEquals("?", HeightGrid.cellText(ColumnHeights(null, null, null)))
        assertEquals("?", HeightGrid.cellText(null))
    }

    @Provide
    fun heights(): Arbitrary<ColumnHeights> {
        val level = Arbitraries.integers().between(-300, 300).injectNull(0.4)
        return Combinators.combine(level, level, level).`as` { top, atLeast, atMost -> ColumnHeights(top, atLeast, atMost) }
    }

    @Property
    fun aCellIsAsciiHeightsOnly(@ForAll("heights") heights: ColumnHeights) {
        val text = HeightGrid.cellText(heights)
        assertTrue(CELL.matches(text), "cell text $text")
        val measured = heights.top != null || (heights.atLeast != null && heights.atLeast == heights.atMost)
        assertEquals(!measured, text.endsWith("?"), "a ? marks exactly the unmeasured cells: $text")
    }

    @Test
    fun theWireHasExactlyTheseKeys() {
        val report = HeightGrid.report(mapOf(BlockColumn(0, 1) to ColumnHeights(0, null, 0)), BlockColumn(0, 0), 12.0)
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
        private const val LEVEL = "(0|[+-][1-9][0-9]*)"
        val CELL = Regex("$LEVEL|$LEVEL\\.\\.$LEVEL\\?|>=$LEVEL\\?|<=$LEVEL\\?|\\?")
    }
}
