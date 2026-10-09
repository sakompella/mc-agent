package dev.clef.lamo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class RunIdAndCommandTest {
    @Test
    void runIdsCannotEscapeTheRunsFolder() {
        for (String bad : List.of("", "../x", "a/b", ".hidden", "a b", "x".repeat(81))) {
            assertThrows(IllegalArgumentException.class, () -> new RunId(bad), bad);
        }
        assertEquals("20261009-101500-gold-sonnet", new RunId("20261009-101500-gold-sonnet").value());
    }

    @Test
    void parsesTheThreeCommands() {
        assertEquals(new LamoCommand.Parsed.Start(new RunId("r1")), LamoCommand.parse(new String[] {"run", "start", "r1"}));
        assertInstanceOf(LamoCommand.Parsed.Stop.class, LamoCommand.parse(new String[] {"run", "stop"}));
        assertInstanceOf(LamoCommand.Parsed.Status.class, LamoCommand.parse(new String[] {"run", "status"}));
    }

    @Test
    void rejectsEverythingElse() {
        for (String[] args : List.of(new String[] {}, new String[] {"run"}, new String[] {"run", "start"}, new String[] {"run", "start", "../x"}, new String[] {"run", "stop", "x"}, new String[] {"go"})) {
            assertInstanceOf(LamoCommand.Parsed.Invalid.class, LamoCommand.parse(args), String.join(" ", args));
        }
    }

    @Test
    void configuredNamesWinAndTheFileIsTheFallback(@TempDir Path dir) throws Exception {
        Path file = dir.resolve("player_name.txt");
        Files.writeString(file, "lamo\n");
        assertEquals(TrackedPlayers.of(List.of("Other")), TrackedPlayers.load(List.of("Other"), file));
        assertEquals(TrackedPlayers.of(List.of("LAMO")), TrackedPlayers.load(List.of(), file));
        assertEquals(true, TrackedPlayers.load(List.of(), file).has("Lamo"));
        assertEquals(List.of(), TrackedPlayers.load(List.of(), dir.resolve("missing.txt")).names().stream().toList());
    }
}
