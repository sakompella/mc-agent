package dev.lamo

import com.google.gson.Gson
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

class HeightGridTest {
    @HegelTest
    fun theTurnIsAMultipleOfFifteenWithinFortyFive(tc: TestCase) {
        val yaw = tc.draw(doubles().min(-10_000.0).max(10_000.0), "yaw")
        val turn = HeightGrid.turnDeg(yaw)
        assertTrue(turn in -45..45 && turn % 15 == 0, "turn $turn at yaw $yaw")
    }

    @HegelTest
    fun onABlockAxisEachCellIsItsColumn(tc: TestCase) {
        val quarters = tc.draw(integers().min(-8).max(8), "quarters")
        val x = tc.draw(integers().min(-1000).max(1000), "x")
        val z = tc.draw(integers().min(-1000).max(1000), "z")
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

    private val columnHeights = composite<ColumnHeights> { tc: TestCase ->
        val level = integers().min(-600).max(600)
        val a = tc.draw(level)
        val b = tc.draw(level)
        val known = tc.draw(integers().min(0).max(3))
        ColumnHeights(h(minOf(a, b)).takeIf { known and 1 != 0 }, h(maxOf(a, b)).takeIf { known and 2 != 0 })
    }

    @HegelTest
    fun aCellIsAsciiHeightsOnly(tc: TestCase) {
        val heights = tc.draw(columnHeights, "heights")
        val text = HeightGrid.cellText(heights)
        assertTrue(CELL.matches(text), "cell text $text")
        assertEquals(heights.exact == null, text.endsWith("?"), "a ? marks exactly the cells without an exact height: $text")
    }

    private val lavaAhead = mapOf(BlockColumn(0, 1) to ColumnNames.Top("Grass Block", fluid = false), BlockColumn(0, 2) to ColumnNames.Top("Lava", fluid = true))

    private fun report() = HeightGrid.report(mapOf(BlockColumn(0, 1) to ColumnHeights(h(0), h(0))), lavaAhead, BlockColumn(0, 0), 12.0)

    @Test
    fun withoutNamesTheWireIsExactlyWhatItWasBeforeNamesExisted() {
        val json = Gson().toJsonTree(report().wire(withNames = false)).asJsonObject
        assertEquals(setOf("turn", "rows"), json.keySet())
        assertEquals("grid turned 15° left of your view", json.get("turn").asString)
        assertEquals(listOf("?", "?", "?", "?", "?"), json.getAsJsonArray("rows")[0].asJsonArray.map { it.asString })
        assertEquals(listOf("0", "?", "?", "?", "?"), json.getAsJsonArray("rows")[2].asJsonArray.map { it.asString })
        assertEquals(
            """{"turn":"grid turned 15° left of your view","rows":[["?","?","?","?","?"],["?","?","?","?","?"],["0","?","?","?","?"],["?","?","?","?","?"],["?","?","?","?","?"]]}""",
            Gson().toJson(report().wire(withNames = false)),
        )
    }

    @Test
    fun withNamesTheWireAddsTheNamesAndAFluidCellLosesItsHeightAndKeepsItsNulls() {
        val json = Gson().toJsonTree(report().wire(withNames = true)).asJsonObject
        assertEquals(setOf("turn", "rows", "names"), json.keySet())
        val centreRow = json.getAsJsonArray("rows")[2].asJsonArray
        assertEquals(listOf("0", null, "?", "?", "?"), centreRow.map { if (it.isJsonNull) null else it.asString })
        assertEquals(report().wire(withNames = false)["rows"].let { (it as List<*>)[0] }, json.getAsJsonArray("rows")[0].asJsonArray.map { it.asString })
        val centre = json.getAsJsonArray("names")[2].asJsonArray
        assertEquals(listOf("Grass Block", "Lava", null, null, null), centre.map { if (it.isJsonNull) null else it.asString })
        assertTrue(Gson().toJson(report().wire(withNames = true)).contains(""""names":[[null,null,null,null,null],"""))
    }

    @Test
    fun theReportHasNoOtherFieldThanTheAllowList() {
        assertEquals(setOf("turn", "rows", "names", "fluid"), HeightGridReport::class.java.declaredFields.map { it.name }.toSet())
    }

    @Test
    fun aGridItsNamesAndItsFluidCellsAreFiveByFiveAndANameIsADisplayName() {
        val turn = "grid lined up with your view"
        val cells = List(5) { List(5) { "?" } }
        val noNames = List(5) { List<String?>(5) { null } }
        val noFluid = List(5) { List(5) { false } }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, List(5) { List(4) { "?" } }, noNames, noFluid) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, List(4) { List(5) { "?" } }, noNames, noFluid) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, List(5) { List<String?>(4) { null } }, noFluid) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, noNames.mapIndexed { i, row -> if (i == 3) row.mapIndexed { j, _ -> if (j == 1) "Stone 5" else null } else row }, noFluid) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, noNames, List(5) { List(4) { false } }) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, noNames, List(5) { List(5) { true } }) }
    }

    private companion object {
        private const val LEVEL = "(0|[+-](0\\.5|[1-9][0-9]*(\\.5)?))"
        val CELL = Regex("$LEVEL|$LEVEL\\.\\.$LEVEL\\?|>=$LEVEL\\?|<=$LEVEL\\?|\\?")
    }
}
