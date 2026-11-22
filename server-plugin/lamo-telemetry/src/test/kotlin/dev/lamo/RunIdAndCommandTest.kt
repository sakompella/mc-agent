package dev.lamo

import java.nio.file.Files
import java.nio.file.Path
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir

class RunIdAndCommandTest {
    @Test
    fun runIdsCannotEscapeTheRunsFolder() {
        for (bad in listOf("", "../x", "a/b", ".hidden", "a b", "x".repeat(81))) {
            assertThrows<IllegalArgumentException>(bad) { RunId(bad) }
        }
        assertEquals("20261009-101500-gold-sonnet", RunId("20261009-101500-gold-sonnet").value)
    }

    @Test
    fun parsesTheThreeCommands() {
        assertEquals(LamoCommand.Parsed.Start(RunId("r1")), LamoCommand.parse(arrayOf("run", "start", "r1")))
        assertEquals(LamoCommand.Parsed.Stop, LamoCommand.parse(arrayOf("run", "stop")))
        assertEquals(LamoCommand.Parsed.Status, LamoCommand.parse(arrayOf("run", "status")))
    }

    @Test
    fun parsesTheWorldCommands() {
        assertEquals(LamoCommand.Parsed.CreateWorld(WorldName("bench_t1"), -7L), LamoCommand.parse(arrayOf("world", "create", "bench_t1", "-7")))
        assertEquals(LamoCommand.Parsed.LoadWorld(WorldName("bench_t1")), LamoCommand.parse(arrayOf("world", "load", "bench_t1")))
        assertEquals(LamoCommand.Parsed.UnloadWorld(WorldName("bench_t1"), save = false), LamoCommand.parse(arrayOf("world", "unload", "bench_t1", "discard")))
        assertEquals(LamoCommand.Parsed.UnloadWorld(WorldName("bench_t1"), save = true), LamoCommand.parse(arrayOf("world", "unload", "bench_t1", "save")))
    }

    @Test
    fun worldCommandsReachOnlyBenchWorlds() {
        val others =
            listOf(
                arrayOf("world", "load", "world"),
                arrayOf("world", "create", "bench_t1"),
                arrayOf("world", "create", "bench_t1", "9223372036854775808"),
                arrayOf("world", "unload", "bench_t1", "maybe"),
                arrayOf("world", "load", "bench_../x"),
                arrayOf("world", "load", "bench_t1_nether"),
                arrayOf("world", "create", "bench_t1_the_end", "1"),
                arrayOf("world"),
            )
        for (args in others) {
            assertInstanceOf(LamoCommand.Parsed.Invalid::class.java, LamoCommand.parse(args), args.joinToString(" "))
        }
    }

    @Test
    fun rejectsEverythingElse() {
        val others = listOf(emptyArray(), arrayOf("run"), arrayOf("run", "start"), arrayOf("run", "start", "../x"), arrayOf("run", "stop", "x"), arrayOf("go"))
        for (args in others) {
            assertInstanceOf(LamoCommand.Parsed.Invalid::class.java, LamoCommand.parse(args), args.joinToString(" "))
        }
    }

    @Test
    fun theTrackedNameComesFromThePlayerFile(@TempDir dir: Path) {
        val file = dir.resolve("player_name.txt")
        Files.writeString(file, "lamo\n")
        assertTrue(TrackedPlayers.load(file).has("Lamo"))
        assertEquals(emptySet<String>(), TrackedPlayers.load(dir.resolve("missing.txt")).names)
    }
}
