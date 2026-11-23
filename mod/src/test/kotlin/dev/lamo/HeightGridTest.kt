package dev.lamo

import com.google.gson.Gson
import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.sampledFrom
import dev.hegel.HegelTest
import dev.hegel.TestCase
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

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

    private fun halfBlocks(halves: Int?) = halves?.let(::HalfBlocks)

    @Test
    fun eachCellFormHasItsText() {
        assertEquals("0", HeightGrid.cellText(ColumnHeights(halfBlocks(0), halfBlocks(0))))
        assertEquals("+0.5", HeightGrid.cellText(ColumnHeights(halfBlocks(1), halfBlocks(1))))
        assertEquals("-6", HeightGrid.cellText(ColumnHeights(halfBlocks(-12), halfBlocks(-12))))
        assertEquals("-2..+1.5?", HeightGrid.cellText(ColumnHeights(halfBlocks(-4), halfBlocks(3))))
        assertEquals(">=+2?", HeightGrid.cellText(ColumnHeights(halfBlocks(4), null)))
        assertEquals("<=-3.5?", HeightGrid.cellText(ColumnHeights(null, halfBlocks(-7))))
        assertEquals("?", HeightGrid.cellText(ColumnHeights(null, null)))
        assertEquals("?", HeightGrid.cellText(null))
    }

    @Test
    fun boundsThatContradictEachOtherCannotBeMade() {
        assertThrows<IllegalArgumentException> { ColumnHeights(halfBlocks(20), halfBlocks(-4)) }
    }

    private val columnHeights =
        composite<ColumnHeights> { tc: TestCase ->
            val level = integers().min(-600).max(600)
            val a = tc.draw(level)
            val b = tc.draw(level)
            val known = tc.draw(integers().min(0).max(3))
            ColumnHeights(halfBlocks(minOf(a, b)).takeIf { known and 1 != 0 }, halfBlocks(maxOf(a, b)).takeIf { known and 2 != 0 })
        }

    @HegelTest
    fun aCellIsAsciiHeightsOnly(tc: TestCase) {
        val heights = tc.draw(columnHeights, "heights")
        val text = HeightGrid.cellText(heights)
        assertTrue(CELL.matches(text), "cell text $text")
        assertEquals(heights.exact == null, text.endsWith("?"), "a ? marks exactly the cells without an exact height: $text")
    }

    private val lavaAhead =
        mapOf(BlockColumn(0, 1) to ColumnNames.Top("grass_block", fluid = false), BlockColumn(0, 2) to ColumnNames.Top("lava", fluid = true))

    private fun report() = HeightGrid.report(mapOf(BlockColumn(0, 1) to ColumnHeights(halfBlocks(0), halfBlocks(0))), lavaAhead, BlockColumn(0, 0), 12.0)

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
        assertEquals((report().wire(withNames = false)["rows"] as List<*>)[0], json.getAsJsonArray("rows")[0].asJsonArray.map { it.asString })
        val centre = json.getAsJsonArray("names")[2].asJsonArray
        assertEquals(listOf("grass_block", "lava", null, null, null), centre.map { if (it.isJsonNull) null else it.asString })
        assertTrue(Gson().toJson(report().wire(withNames = true)).contains(""""names":[[null,null,null,null,null],"""))
    }

    private val baselineBody =
        """{"turn":"grid turned 15° left of your view","rows":[["?","?","?","?","?"],["?","?","?","?","?"],["0","?","?","?","?"],["?","?","?","?","?"],["?","?","?","?","?"]]}"""

    private val baselineBodyWithNames =
        """{"turn":"grid turned 15° left of your view","rows":[["?","?","?","?","?"],["?","?","?","?","?"],["0",null,"?","?","?"],["?","?","?","?","?"],["?","?","?","?","?"]],""" +
            """"names":[[null,null,null,null,null],[null,null,null,null,null],["grass_block","lava",null,null,null],[null,null,null,null,null],[null,null,null,null,null]]}"""

    @Test
    fun theFiveAheadBodyIsTheOneFromBeforeAheadExistedWithAndWithoutNames() {
        assertEquals(baselineBody, Gson().toJson(report().wire(withNames = false)))
        assertEquals(baselineBody, Gson().toJson(report().wire(withNames = false, ahead = 5)))
        assertEquals(baselineBodyWithNames, Gson().toJson(report().wire(withNames = true)))
        assertEquals(baselineBodyWithNames, Gson().toJson(report().wire(withNames = true, ahead = 5)))
    }

    @Test
    fun aGridHoldsNoMoreThanTheMostAHeadAndAskingForMoreOrFewerThanItAllowsIsRefused() {
        val turn = "grid lined up with your view"
        fun held(ahead: Int) =
            HeightGridReport(turn, List(5) { List(ahead) { "?" } }, List(5) { List<String?>(ahead) { null } }, List(5) { List(ahead) { false } })
        assertThrows<IllegalArgumentException> { held(4) }
        assertThrows<IllegalArgumentException> { held(11) }
        assertEquals(10, held(10).wire(withNames = false, ahead = 10)["rows"].let { (it as List<*>)[0] as List<*> }.size)
        assertThrows<IllegalArgumentException> { held(10).wire(withNames = false, ahead = 4) }
        assertThrows<IllegalArgumentException> { held(10).wire(withNames = false, ahead = 11) }
        assertThrows<IllegalArgumentException> { held(7).wire(withNames = false, ahead = 8) }
    }

    private val reports =
        composite<HeightGridReport> { tc: TestCase ->
            val rows = List(5) { List(HeightGrid.MAX_AHEAD) { HeightGrid.cellText(tc.draw(columnHeights)) } }
            val names = List(5) { _ -> List(HeightGrid.MAX_AHEAD) { _ -> tc.draw(sampledFrom(listOf("", "stone", "lava"))).takeIf { it.isNotEmpty() } } }
            val fluid = names.map { row -> row.map { it != null && tc.draw(booleans()) } }
            HeightGridReport("grid lined up with your view", rows, names, fluid)
        }

    @HegelTest
    fun askingForFewerCellsAheadKeepsTheNearestOnesOfEveryRow(tc: TestCase) {
        val ahead = tc.draw(integers().min(HeightGrid.ASKABLE.first).max(HeightGrid.ASKABLE.last), "ahead")
        val withNames = tc.draw(booleans(), "withNames")
        val report = tc.draw(reports, "report")
        val all = report.wire(withNames, HeightGrid.MAX_AHEAD)
        val some = report.wire(withNames, ahead)
        assertEquals(all.keys, some.keys)
        assertEquals(if (withNames) setOf("turn", "rows", "names") else setOf("turn", "rows"), some.keys)
        for (key in some.keys - "turn") {
            val wanted = (all[key] as List<*>).map { (it as List<*>).take(ahead) }
            assertEquals(wanted, some[key], "$key at ahead $ahead")
            assertTrue((some[key] as List<*>).size == 5 && (some[key] as List<*>).all { (it as List<*>).size == ahead })
        }
        assertEquals(report.wire(withNames), report.wire(withNames, HeightGrid.DEFAULT_AHEAD))
    }

    @HegelTest
    fun aQueryIsTheFrameThenNamesThenAheadAndParsesBackAsAsked(tc: TestCase) {
        val frame = tc.draw(integers().min(0).max(1_000_000_000), "frame")
        val names = tc.draw(booleans(), "names")
        val asksAhead = tc.draw(booleans(), "asksAhead")
        val ahead = tc.draw(integers().min(HeightGrid.ASKABLE.first).max(HeightGrid.ASKABLE.last), "ahead")
        val query = "frame=$frame" + (if (names) "&names=1" else "") + if (asksAhead) "&ahead=$ahead" else ""
        assertEquals(HeightGridQuery(frame.toLong(), names, if (asksAhead) ahead else HeightGrid.DEFAULT_AHEAD), HeightGridQuery.parse(query))
    }

    @HegelTest
    fun aNumberAheadOutsideTheAllowedRangeIsRefused(tc: TestCase) {
        val below = tc.draw(booleans(), "below")
        val ahead =
            if (below) tc.draw(integers().min(-20).max(HeightGrid.ASKABLE.first - 1), "ahead")
            else tc.draw(integers().min(HeightGrid.ASKABLE.last + 1).max(100_000), "ahead")
        assertThrows<IllegalArgumentException> { HeightGridQuery.parse("frame=3&ahead=$ahead") }
    }

    @Test
    fun anyOtherQueryIsRefused() {
        val refused =
            listOf(
                null,
                "",
                "ahead=6",
                "frame=",
                "frame=-1",
                "frame=01",
                "frame=1&ahead=",
                "frame=1&ahead=05",
                "frame=1&ahead=+6",
                "frame=1&ahead=6.0",
                "frame=1&ahead=six",
                "frame=1&ahead=6&names=1",
                "frame=1&names=1&ahead=6&",
                "frame=1&",
                "frame=1&ahead=6&ahead=7",
                "frame=1&names=1&names=1",
                "frame=1&names=0",
                "frame=1&other=1",
                "frame=1&ahead=6#",
                "names=1&frame=1",
                "frame=1&frame=1",
                "frame=12345678901234567890",
            )
        for (query in refused) assertThrows<IllegalArgumentException>("query $query") { HeightGridQuery.parse(query) }
        assertEquals(HeightGridQuery(Long.MAX_VALUE, names = true, ahead = 10), HeightGridQuery.parse("frame=9223372036854775807&names=1&ahead=10"))
    }

    @Test
    fun theReportHasNoOtherFieldThanTheAllowList() {
        assertEquals(setOf("turn", "rows", "names", "fluid", "from", "near"), HeightGridReport::class.java.declaredFields.map { it.name }.toSet())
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
        assertThrows<IllegalArgumentException> {
            HeightGridReport(
                turn,
                cells,
                noNames.mapIndexed { i, row -> if (i == 3) row.mapIndexed { j, _ -> if (j == 1) "Stone 5" else null } else row },
                noFluid,
            )
        }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, noNames, List(5) { List(4) { false } }) }
        assertThrows<IllegalArgumentException> { HeightGridReport(turn, cells, noNames, List(5) { List(5) { true } }) }
    }

    @HegelTest
    fun addingTheOwnRankPreservesEveryExistingWireByte(tc: TestCase) {
        val old = tc.draw(reports, "report")
        val ahead = tc.draw(integers().min(5).max(10), "ahead")
        val names = tc.draw(booleans(), "names")
        val own =
            HeightGridReport(old.turn, old.rows.map { listOf("?") + it }, old.names.map { listOf("water") + it }, old.fluid.map { listOf(true) + it }, from = 0)
        assertEquals(Gson().toJson(old.wire(names, ahead)), Gson().toJson(own.wire(names, ahead)))
        val body = own.wire(names, ahead, from = 0)
        assertEquals(if (names) setOf("turn", "rows", "names", "from") else setOf("turn", "rows", "from"), body.keys)
        assertEquals(0, body["from"])
        for (key in listOf("rows") + if (names) listOf("names") else emptyList()) {
            val rows = body[key] as List<*>
            assertEquals(5, rows.size)
            assertEquals(old.wire(names, ahead)[key], rows.map { (it as List<*>).drop(1) })
            assertTrue(rows.all { (it as List<*>).size == ahead + 1 })
        }
        assertEquals(if (names) null else "?", ((body["rows"] as List<*>)[2] as List<*>)[0])
        if (names) assertEquals("water", ((body["names"] as List<*>)[2] as List<*>)[0])
    }

    @HegelTest
    fun ownRankCellsRotateAndTranslateWithTheExistingGrid(tc: TestCase) {
        val x = tc.draw(integers().min(-10_000).max(10_000), "x")
        val z = tc.draw(integers().min(-10_000).max(10_000), "z")
        val yaw = tc.draw(doubles().min(-10_000.0).max(10_000.0), "yaw")
        val feet = BlockColumn(x, z)
        val own = HeightGrid.cellColumns(feet, yaw, from = 0)
        val existing = HeightGrid.cellColumns(feet, yaw)
        assertEquals(feet, own[2][0])
        assertEquals(existing, own.map { it.drop(1) })
        for (row in own) {
            val stepX = row[1].x - row[0].x
            val stepZ = row[1].z - row[0].z
            assertEquals(1, abs(stepX) + abs(stepZ))
            assertTrue(row.zipWithNext().all { (a, b) -> b.x - a.x == stepX && b.z - a.z == stepZ })
        }
    }

    @HegelTest
    fun fromQueriesRoundTripAndDefaultToOne(tc: TestCase) {
        val frame = tc.draw(integers().min(0).max(1_000_000), "frame")
        val names = tc.draw(booleans(), "names")
        val ahead = tc.draw(integers().min(5).max(10), "ahead")
        val from = tc.draw(integers().min(0).max(1), "from")
        val base = "frame=$frame" + (if (names) "&names=1" else "") + "&ahead=$ahead"
        assertEquals(HeightGridQuery(frame.toLong(), names, ahead, from), HeightGridQuery.parse("$base&from=$from"))
        assertEquals(HeightGridQuery(frame.toLong(), names, ahead, 1), HeightGridQuery.parse(base))
    }

    @Test
    fun invalidFromQueriesAndUnavailableRanksAreRefused() {
        for (bad in listOf("-1", "2", "00", "+0", "0.0", "zero", "")) assertThrows<IllegalArgumentException> { HeightGridQuery.parse("frame=1&from=$bad") }
        for (bad in listOf("frame=1&from=0&from=0", "frame=1&from=0&names=1", "frame=1&from=0&ahead=5", "frame=1&from=0&", "from=0&frame=1")) assertThrows<
            IllegalArgumentException
        > {
            HeightGridQuery.parse(bad)
        }
        val old =
            HeightGridReport("grid lined up with your view", List(5) { List(5) { "?" } }, List(5) { List<String?>(5) { null } }, List(5) { List(5) { false } })
        assertThrows<IllegalArgumentException> { old.wire(false, from = 0) }
        assertThrows<IllegalArgumentException> { report().wire(false, from = -1) }
        assertThrows<IllegalArgumentException> { report().wire(false, from = 2) }
    }

    @Test
    fun anUnseenOwnColumnStaysUnknownEvenWhenAnAheadColumnIsKnown() {
        val own = report().wire(withNames = true, from = 0)
        assertEquals("?", ((own["rows"] as List<*>)[2] as List<*>)[0])
        assertEquals(null, ((own["names"] as List<*>)[2] as List<*>)[0])
        assertEquals("0", ((own["rows"] as List<*>)[2] as List<*>)[1])
    }

    private companion object {
        private const val LEVEL = "(0|[+-](0\\.5|[1-9][0-9]*(\\.5)?))"
        val CELL = Regex("$LEVEL|$LEVEL\\.\\.$LEVEL\\?|>=$LEVEL\\?|<=$LEVEL\\?|\\?")
    }
}
