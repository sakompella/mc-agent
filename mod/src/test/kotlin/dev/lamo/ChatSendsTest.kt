package dev.lamo

import com.google.gson.Gson
import dev.hegel.Generators.booleans
import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.integers
import dev.hegel.Generators.lists
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ChatSendsTest {
    private val gson = Gson()

    private fun body(id: String, text: String) = gson.toJson(mapOf("id" to id, "text" to text))

    private fun rejects(body: String) {
        assertThrows(IllegalArgumentException::class.java) { ChatRequest.parse(body) }
    }

    /** Text the game lets a player type, at most [ChatRequest.MAX_TEXT] characters, not blank. */
    private fun typable(tc: TestCase, label: String): String =
        "a" + tc.draw(text().excludeCategories("Cc", "Cs").excludeCharacters("\u00a7").maxSize(100), label)

    @HegelTest
    fun aValidRequestParsesToItsIdAndText(tc: TestCase) {
        val id = tc.draw(fromRegex("[A-Za-z0-9_.:-]{1,64}"), "id")
        val text = typable(tc, "text")
        val request = ChatRequest.parse(body(id, text))
        assertEquals(id, request.id)
        assertEquals(text, request.text)
    }

    @HegelTest
    fun aCharacterThePlayerCannotTypeIsRefusedWherever(tc: TestCase) {
        val bad = tc.draw(sampledFrom('\u0000', '\n', '\r', '\t', '\u001f', '\u007f', '\u00a7'), "bad")
        val text = typable(tc, "text")
        val at = tc.draw(integers().min(0).max(text.length), "at")
        rejects(body("id1", text.substring(0, at) + bad + text.substring(at)))
    }

    @HegelTest
    fun theTextBoundIsTheGamesChatLimit(tc: TestCase) {
        val length = tc.draw(integers().min(0).max(400), "length")
        val body = body("id1", "a".repeat(length))
        if (length in 1..ChatRequest.MAX_TEXT) assertEquals(length, ChatRequest.parse(body).text.length) else rejects(body)
    }

    @HegelTest
    fun anIdOutsideTheAllowedCharactersOrLengthIsRefused(tc: TestCase) {
        val id = tc.draw(text().maxSize(80), "id")
        if (Regex("[A-Za-z0-9_.:-]{1,64}").matches(id)) assertEquals(id, ChatRequest.parse(body(id, "hi")).id) else rejects(body(id, "hi"))
    }

    @Test
    fun onlyAnIdAndATextAreAccepted() {
        rejects("""{"id":"a"}""")
        rejects("""{"text":"hi"}""")
        rejects("""{"id":"a","text":"hi","extra":1}""")
        rejects("""{"id":"a","id":"b","text":"hi"}""")
        rejects("""{"id":1,"text":"hi"}""")
        rejects("""{"id":"a","text":null}""")
        rejects("""[{"id":"a","text":"hi"}]""")
        rejects("""{"id":"a","text":"hi"} x""")
        rejects("")
        rejects("""{"id":"a","text":"   "}""")
    }

    @HegelTest
    fun eachIdIsTransmittedOnceAndARepeatReportsDuplicate(tc: TestCase) {
        val sent = ArrayList<String>()
        val sends = ChatSends({ sent += it })
        val requests = tc.draw(lists(integers().min(0).max(7)).maxSize(60), "ids")
        val seen = HashSet<String>()
        requests.forEachIndexed { i, n ->
            val id = "id$n"
            assertEquals(!seen.add(id), sends.send(ChatRequest(id, "text $i")))
        }
        assertEquals(requests.distinct().map { "text ${requests.indexOf(it)}" }, sent)
    }

    @HegelTest
    fun aSendThatFailsIsNotRemembered(tc: TestCase) {
        val works = tc.draw(lists(booleans()).minSize(1).maxSize(30), "works")
        val request = ChatRequest("one", "hello")
        val delivered = ArrayList<String>()
        var calls = 0
        val sends =
            ChatSends({
                if (!works[calls++]) throw ChatUnavailable(409, "Not in a world")
                delivered += it
            })
        var remembered = false
        repeat(works.size) {
            val before = calls
            when {
                remembered -> {
                    assertTrue(sends.send(request))
                    assertEquals(before, calls)
                }
                works[calls] -> {
                    assertFalse(sends.send(request))
                    remembered = true
                }
                else -> assertThrows(ChatUnavailable::class.java) { sends.send(request) }
            }
        }
        assertEquals(if (remembered) 1 else 0, delivered.size)
    }

    @Test
    fun onlyTheWhisperCommandIsACommand() {
        for (whisper in listOf("/msg Alex hi there", "/tell lamo_b hello", "/w Alex x")) assertTrue(WhisperCommand.matches(whisper), whisper)
        for (other in
            listOf(
                "/kill Alex",
                "/msg",
                "/msg Alex",
                "/msg Alex ",
                "/msg Al ex hi",
                "msg Alex hi",
                "/msg seventeen_chars_xx hi",
                "/msg Alex hi\n/kill",
                "/gamemode creative",
            )) assertFalse(WhisperCommand.matches(other), other)
    }
}
