package dev.lamo

import com.google.gson.Gson
import dev.hegel.Generators.booleans
import dev.hegel.Generators.composite
import dev.hegel.Generators.doubles
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.longs
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertDoesNotThrow
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

class InputRequestTest {
    private fun rejects(body: String) {
        assertThrows<IllegalArgumentException>(body) { InputRequest.parse(body) }
    }

    private val wireNames = Action.entries.map { it.wire }

    @Test
    fun namesAreExactlyTheSupportedSet() {
        assertEquals(22, Action.entries.size)
        assertEquals(22, wireNames.toSet().size)
        assertTrue(wireNames.containsAll(listOf("forward", "back", "left", "right", "jump", "sneak",
            "sprint", "attack", "use", "inventory", "drop", "hotbar_1", "hotbar_9", "close_screen", "respawn")))
        assertTrue((1..9).all { Action.fromWire("hotbar_$it") != null })
    }

    @Test
    fun parsesValidBodies() {
        val r = InputRequest.parse(""" {"hold":["forward","sprint"],"release":["back"],"tap":["hotbar_3"],"release_all":true} """)
        assertEquals(listOf(Action.FORWARD, Action.SPRINT), r.hold)
        assertEquals(listOf(Action.BACK), r.release)
        assertEquals(listOf(Action.HOTBAR_3), r.tap)
        assertTrue(r.releaseAll)
        assertEquals(0.0, r.yawDeg)
        assertEquals(0.0, r.pitchDeg)

        val empty = InputRequest.parse("{}")
        assertEquals(emptyList<Action>(), empty.hold)
        assertFalse(empty.releaseAll)
    }

    @Test
    fun holdMsIsOptionalAndBounded() {
        assertEquals(0, InputRequest.parse("""{"hold":["forward"]}""").holdMs)
        assertEquals(250, InputRequest.parse("""{"hold":["forward"],"hold_ms":250}""").holdMs)
        assertEquals(5000, InputRequest.parse("""{"hold_ms":5000}""").holdMs)
        rejects("""{"hold_ms":0}""")
        rejects("""{"hold_ms":-1}""")
        rejects("""{"hold_ms":5001}""")
        rejects("""{"hold_ms":2.5}""")
        rejects("""{"hold_ms":"250"}""")
        rejects("""{"hold_ms":null}""")
        rejects("""{"hold_ms":1,"hold_ms":2}""")
    }

    @Test
    fun everyNameIsAccepted() {
        val all = wireNames.joinToString(",") { "\"$it\"" }
        assertEquals(Action.entries, InputRequest.parse("""{"tap":[$all]}""").tap)
    }

    @Test
    fun rejectsBadJsonAndWrongTopLevel() {
        for (body in listOf("", "   ", "{", """{"hold":[}""", "[]", "\"hold\"", "null", "42", "true", "{} {}", "{}x",
            "{hold:[]}", "{'hold':[]}", """{"hold":[],}""")) {
            rejects(body)
        }
    }

    @Test
    fun rejectsWrongFieldTypes() {
        for (body in listOf("""{"hold":"forward"}""", """{"hold":null}""", """{"hold":{}}""", """{"hold":5}""",
            """{"hold":[1]}""", """{"hold":[null]}""", """{"hold":[true]}""", """{"hold":[["forward"]]}""",
            """{"hold":[{}]}""", """{"tap":1.5}""", """{"release":false}""", """{"release_all":"true"}""",
            """{"release_all":1}""", """{"release_all":null}""", """{"release_all":[]}""")) {
            rejects(body)
        }
    }

    @Test
    fun rejectsUnknownNamesAndCase() {
        for (body in listOf("""{"hold":["fly"]}""", """{"hold":["Forward"]}""", """{"tap":[""]}""",
            """{"tap":["hotbar_0"]}""", """{"tap":["hotbar_10"]}""", """{"release":[" jump"]}""")) {
            rejects(body)
        }
    }

    @Test
    fun rejectsUnknownAndDuplicateFields() {
        for (body in listOf("""{"foo":1}""", """{"yaw":10}""", """{"pitch":10}""", """{"yawDeg":10}""",
            """{"pitchDeg":10}""", """{"yaw_deg":1,"pitch_deg":2}""", """{"look":{"yaw":1}}""", """{"Hold":[]}""",
            """{"hold":[],"hold":[]}""")) {
            rejects(body)
        }
    }

    @Test
    fun parsesLookWithExactDecimals() {
        val r = InputRequest.parse("""{"look":{"yaw_deg":-12.5,"pitch_deg":0.1}}""")
        assertEquals(-12.5, r.yawDeg)
        assertEquals(0.1, r.pitchDeg)
        assertEquals(180.0, InputRequest.parse("""{"look":{"yaw_deg":1.8e2}}""").yawDeg)
        val yawOnly = InputRequest.parse("""{"look":{"yaw_deg":33.25}}""")
        assertEquals(33.25, yawOnly.yawDeg)
        assertEquals(0.0, yawOnly.pitchDeg)
        val pitchOnly = InputRequest.parse("""{"look":{"pitch_deg":-89.999}}""")
        assertEquals(0.0, pitchOnly.yawDeg)
        assertEquals(-89.999, pitchOnly.pitchDeg)
        assertEquals(0.0, InputRequest.parse("""{"look":{}}""").yawDeg)
    }

    @Test
    fun rejectsBadLook() {
        for (body in listOf("""{"look":null}""", """{"look":5}""", """{"look":[]}""", """{"look":"x"}""",
            """{"look":{"yaw_deg":"1"}}""", """{"look":{"yaw_deg":null}}""", """{"look":{"pitch_deg":true}}""",
            """{"look":{"pitch_deg":[1]}}""", """{"look":{"yaw_deg":NaN}}""", """{"look":{"yaw_deg":Infinity}}""",
            """{"look":{"pitch_deg":-Infinity}}""", """{"look":{"pitch_deg":1e999}}""", """{"look":{"yaw":1}}""",
            """{"look":{"yawDeg":1}}""", """{"look":{"roll_deg":1}}""", """{"look":{"yaw_deg":1,"yaw_deg":2}}""")) {
            rejects(body)
        }
    }

    @Test
    fun rejectsNonFiniteNumbers() {
        rejects("""{"yaw":NaN}""")
        rejects("""{"yaw":Infinity}""")
        rejects("""{"yaw":1e999}""")
        assertThrows<IllegalArgumentException> { InputRequest(yawDeg = Double.NaN) }
        assertThrows<IllegalArgumentException> { InputRequest(pitchDeg = Double.POSITIVE_INFINITY) }
    }

    @Test
    fun enforcesLimits() {
        val ok = List(InputRequest.MAX_NAMES_PER_LIST) { "\"jump\"" }.joinToString(",")
        assertEquals(InputRequest.MAX_NAMES_PER_LIST, InputRequest.parse("""{"tap":[$ok]}""").tap.size)
        rejects("""{"tap":[$ok,"jump"]}""")

        rejects("""{"tap":[]}""" + " ".repeat(InputRequest.MAX_BODY_CHARS))
        val exactly = "{}" + " ".repeat(InputRequest.MAX_BODY_CHARS - 2)
        assertDoesNotThrow { InputRequest.parse(exactly) }
    }

    @Test
    fun constructorRejectsWhatParseRejects() {
        assertThrows<IllegalArgumentException> { InputRequest(tap = List(InputRequest.MAX_NAMES_PER_LIST + 1) { Action.JUMP }) }
        assertThrows<IllegalArgumentException> { InputRequest(holdMs = -1) }
        assertThrows<IllegalArgumentException> { InputRequest(holdMs = InputRequest.MAX_HOLD_MS + 1) }
    }

    @Test
    fun aBodyWithSeveralFaultsReportsTheFieldFaultFirst() {
        val error = assertThrows<IllegalArgumentException> { InputRequest.parse("""{"hold":["fly"],"foo":1}""") }
        assertEquals("unknown field: foo", error.message)
    }

    private val requests = composite<InputRequest> { tc: TestCase ->
        val actions = lists(sampledFrom(Action.entries)).maxSize(InputRequest.MAX_NAMES_PER_LIST)
        val angles = doubles().min(-1e6).max(1e6)
        InputRequest(
            tc.draw(actions), tc.draw(actions), tc.draw(actions), tc.draw(booleans()),
            tc.draw(angles), tc.draw(angles), tc.draw(longs().min(0).max(InputRequest.MAX_HOLD_MS)),
        )
    }

    /** The fields a client would send for [request], leaving out every field at its default. */
    private fun fields(request: InputRequest): Map<String, Any> = buildMap {
        if (request.hold.isNotEmpty()) put("hold", request.hold.map { it.wire })
        if (request.release.isNotEmpty()) put("release", request.release.map { it.wire })
        if (request.tap.isNotEmpty()) put("tap", request.tap.map { it.wire })
        if (request.releaseAll) put("release_all", true)
        if (request.holdMs > 0) put("hold_ms", request.holdMs)
        // Pair compares boxed Doubles, so -0.0 counts as set, as it does in InputRequest's equals.
        if ((request.yawDeg to request.pitchDeg) != (0.0 to 0.0)) put("look", mapOf("yaw_deg" to request.yawDeg, "pitch_deg" to request.pitchDeg))
    }

    @HegelTest
    fun everyValidRequestSurvivesTheWire(tc: TestCase) {
        val request = tc.draw(requests, "request")
        assertEquals(request, InputRequest.parse(Gson().toJson(fields(request))))
    }

    @HegelTest
    fun anyUnknownFieldIsRejected(tc: TestCase) {
        val request = tc.draw(requests, "request")
        val field = tc.draw(text(), "field")
        tc.assume(field !in setOf("hold", "release", "tap", "release_all", "look", "hold_ms"))
        rejects(Gson().toJson(fields(request) + (field to 1)))
    }

    @HegelTest
    fun anyNameOutsideTheSetIsRejected(tc: TestCase) {
        val name = tc.draw(text(), "name")
        tc.assume(name !in wireNames)
        rejects(Gson().toJson(mapOf("hold" to listOf("forward", name))))
    }

    private fun clickFields(click: ClickRequest): Map<String, Any> {
        val target = when (val target = click.target) {
            is ClickTarget.Point -> mapOf("x" to target.x, "y" to target.y)
            is ClickTarget.Slot -> mapOf("slot" to target.index)
        }
        return target + mapOf("button" to click.button.wire, "shift" to click.shift, "screen" to click.screen)
    }

    private fun clickBody(fields: Map<String, Any?>): String = Gson().newBuilder().serializeNulls().create().toJson(mapOf("click" to fields))

    @HegelTest
    fun everyValidClickSurvivesTheWire(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        assertEquals(InputRequest(click = click), InputRequest.parse(clickBody(clickFields(click))))
    }

    @HegelTest
    fun everyValidSlotClickSurvivesTheWire(tc: TestCase) {
        val click = tc.draw(slotClicks, "click")
        assertEquals(InputRequest(click = click), InputRequest.parse(clickBody(clickFields(click))))
    }

    @HegelTest
    fun aSlotCannotBeCombinedWithEitherPointCoordinate(tc: TestCase) {
        val click = tc.draw(slotClicks, "click")
        val axis = tc.draw(sampledFrom(listOf("x", "y")), "axis")
        rejects(clickBody(clickFields(click) + (axis to tc.draw(fractions))))
        rejects(clickBody(clickFields(click) + mapOf("x" to tc.draw(fractions), "y" to tc.draw(fractions))))
    }

    @HegelTest
    fun anOutOfRangeSlotIsRejected(tc: TestCase) {
        val slot = tc.draw(integers(), "slot")
        tc.assume(slot !in 0..999)
        rejects(clickBody(mapOf("slot" to slot, "screen" to 1)))
        assertThrows<IllegalArgumentException> { ClickTarget.Slot(slot) }
    }

    @HegelTest
    fun aClickOutsideTheFrameIsRejected(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val outside = tc.draw(doubles().min(-1e6).max(1e6), "outside")
        tc.assume(outside < 0.0 || outside > 1.0)
        val axis = tc.draw(sampledFrom(listOf("x", "y")), "axis")
        rejects(clickBody(clickFields(click) + (axis to outside)))
        assertThrows<IllegalArgumentException> { ClickRequest(ClickTarget.Point(outside, (click.target as ClickTarget.Point).y), click.button, click.shift, click.screen) }
    }

    @HegelTest
    fun anyUnknownClickFieldIsRejected(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val field = tc.draw(text(), "field")
        tc.assume(field !in clickFields(click).keys && field != "slot")
        rejects(clickBody(clickFields(click) + (field to 1)))
    }

    @HegelTest
    fun anyButtonOutsideTheSetIsRejected(tc: TestCase) {
        val click = tc.draw(clicks, "click")
        val button = tc.draw(text(), "button")
        tc.assume(button != "left" && button != "right")
        rejects(clickBody(clickFields(click) + ("button" to button)))
    }

    @Test
    fun aClickNeedsAPointAndAScreenAndTakesLeftWithoutShiftByDefault() {
        val minimal = InputRequest.parse("""{"click":{"x":0.5,"y":1,"screen":7}}""")
        assertEquals(ClickRequest(ClickTarget.Point(0.5, 1.0), ClickButton.LEFT, shift = false, screen = 7), minimal.click)
        assertEquals(null, InputRequest.parse("{}").click)
        for (body in listOf("""{"click":{"slot":null,"screen":1}}""", """{"click":{"slot":"1","screen":1}}""",
            """{"click":{"slot":0.5,"screen":1}}""", """{"click":{"slot":0,"slot":1,"screen":1}}""",
            """{"click":{"slot":0}}""", """{"click":{"slot":true,"screen":1}}""", """{"click":null}""", """{"click":5}""", """{"click":[]}""", """{"click":{}}""",
            """{"click":{"x":0.5,"y":0.5}}""", """{"click":{"x":0.5,"screen":1}}""", """{"click":{"y":0.5,"screen":1}}""",
            """{"click":{"x":0.5,"y":0.5,"screen":0}}""", """{"click":{"x":0.5,"y":0.5,"screen":-1}}""",
            """{"click":{"x":0.5,"y":0.5,"screen":1.5}}""", """{"click":{"x":0.5,"y":0.5,"screen":"1"}}""",
            """{"click":{"x":"0.5","y":0.5,"screen":1}}""", """{"click":{"x":NaN,"y":0.5,"screen":1}}""",
            """{"click":{"x":1e999,"y":0.5,"screen":1}}""", """{"click":{"x":0.5,"y":0.5,"screen":1,"shift":1}}""",
            """{"click":{"x":0.5,"y":0.5,"screen":1,"button":null}}""", """{"click":{"x":0.5,"y":0.5,"screen":1,"button":"middle"}}""",
            """{"click":{"x":0.5,"x":0.5,"y":0.5,"screen":1}}""", """{"click":{"x":0.5,"y":0.5,"screen":1},"click":{"x":0.5,"y":0.5,"screen":1}}""")) {
            rejects(body)
        }
    }

    @HegelTest
    fun arbitraryTextIsParsedOrRejectedNeverCrashes(tc: TestCase) {
        val body = tc.draw(text(), "body")
        try {
            InputRequest.parse(body)
        } catch (e: IllegalArgumentException) {
            return
        }
    }
}
