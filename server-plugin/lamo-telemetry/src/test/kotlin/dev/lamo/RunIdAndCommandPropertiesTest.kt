package dev.lamo

import dev.hegel.Generators.fromRegex
import dev.hegel.Generators.lists
import dev.hegel.Generators.oneOf
import dev.hegel.Generators.sampledFrom
import dev.hegel.Generators.text
import dev.hegel.HegelTest
import dev.hegel.TestCase
import java.nio.file.Path
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf

class RunIdAndCommandPropertiesTest {
    private val validId = fromRegex("[A-Za-z0-9][A-Za-z0-9._-]{0,79}")
    private val nearlyValidId = fromRegex("[A-Za-z0-9._/ -]{0,85}")
    private val anyId = oneOf(text().maxSize(90), validId, nearlyValidId)
    private val word = oneOf(sampledFrom("run", "start", "stop", "status"), text().maxSize(6))

    private fun isAcceptable(s: String): Boolean {
        fun ascii(c: Char) = c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9'
        return s.length in 1..80 && ascii(s.first()) && s.all { ascii(it) || it == '.' || it == '_' || it == '-' }
    }

    @HegelTest
    fun aRunIdIsAcceptedExactlyWhenItIsAShortAsciiFileName(tc: TestCase) {
        val s = tc.draw(anyId)
        val accepted = runCatching { RunId(s) }.isSuccess
        assertEquals(isAcceptable(s), accepted, s)
    }

    @HegelTest
    fun anAcceptedRunIdNamesAFileDirectlyInTheRunsFolder(tc: TestCase) {
        val id = runCatching { RunId(tc.draw(anyId)) }.getOrNull()
        tc.assume(id != null)
        val runs = Path.of("runs")
        val file = runs.resolve("${id!!.value}.jsonl")
        assertEquals(runs, file.parent)
        assertEquals("${id.value}.jsonl", file.fileName.toString())
    }

    @HegelTest
    fun aStartWithAValidIdKeepsTheId(tc: TestCase) {
        val id = tc.draw(validId)
        assertEquals(LamoCommand.Parsed.Start(RunId(id)), LamoCommand.parse(arrayOf("run", "start", id)))
    }

    @HegelTest
    fun anExtraArgumentInvalidatesStopAndStatus(tc: TestCase) {
        val command = tc.draw(sampledFrom(listOf("run", "stop"), listOf("run", "status")))
        val parsed = LamoCommand.parse((command + tc.draw(word)).toTypedArray())
        assertInstanceOf(LamoCommand.Parsed.Invalid::class.java, parsed)
    }

    @HegelTest
    fun aStartTakesPlayersExactlyWhenEachIsAPlayerName(tc: TestCase) {
        val id = tc.draw(validId)
        val players = tc.draw(lists(oneOf(word, fromRegex("[A-Za-z0-9_]{1,16}"))).maxSize(4))
        val parsed = LamoCommand.parse((listOf("run", "start", id) + players).toTypedArray())
        val names = players.all { it.matches(Regex("[A-Za-z0-9_]{1,16}")) }
        assertEquals(if (names) LamoCommand.Parsed.Start(RunId(id), players) else null, parsed as? LamoCommand.Parsed.Start)
    }

    @HegelTest
    fun nothingThatDoesNotStartWithRunIsACommand(tc: TestCase) {
        val args = tc.draw(lists(word).maxSize(5))
        tc.assume(args.firstOrNull() != "run")
        assertEquals(LamoCommand.Parsed.Invalid(LamoCommand.USAGE), LamoCommand.parse(args.toTypedArray()))
    }

    @HegelTest
    fun aWorldNameIsAcceptedExactlyWhenItIsABenchFolderName(tc: TestCase) {
        val name = tc.draw(oneOf(text().maxSize(50), fromRegex("bench_[a-z0-9_./]{0,42}"), fromRegex("bench_[a-z0-9_]{0,40}_(nether|the_end)")))
        val acceptable =
            name.startsWith("bench_") &&
                name.length in 7..46 &&
                name.all { it in 'a'..'z' || it in '0'..'9' || it == '_' } &&
                !name.endsWith("_nether") &&
                !name.endsWith("_the_end")
        assertEquals(acceptable, runCatching { WorldName(name) }.isSuccess, name)
    }

    @HegelTest
    fun aStartIsParsedExactlyWhenTheIdIsAcceptable(tc: TestCase) {
        val id = tc.draw(anyId)
        val parsed = LamoCommand.parse(arrayOf("run", "start", id))
        assertEquals(isAcceptable(id), parsed is LamoCommand.Parsed.Start)
        if (parsed is LamoCommand.Parsed.Start) assertEquals(id, parsed.id.value)
    }
}
