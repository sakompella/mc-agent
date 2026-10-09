package dev.clef.lamo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.logging.Logger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class RecorderTest {
    @TempDir Path dir;
    Recorder recorder;

    @BeforeEach
    void open() throws Exception {
        recorder = new Recorder(dir, 1_000, Logger.getAnonymousLogger());
    }

    @AfterEach
    void shut() {
        recorder.close();
    }

    private static Event event(long tick, String type) {
        return new Event(tick, 1_000 + tick, "lamo", type, Fields.of("n", tick));
    }

    @Test
    void aRunFileHoldsEveryEventInOrderAndIsCompleteWhenStopReturns() throws Exception {
        RunId id = new RunId("r1");
        recorder.startRun(id);
        for (int i = 0; i < 500; i++) {
            recorder.emit(event(i, i % 2 == 0 ? "tick" : "damage"));
        }
        Recorder.RunSummary summary = recorder.stopRun();
        List<String> lines = Files.readAllLines(recorder.runFile(id));
        assertEquals(500, lines.size());
        assertEquals(500, summary.events());
        assertEquals(Map.of("tick", 250L, "damage", 250L), summary.byType());
        assertTrue(lines.get(0).startsWith("{\"tick\":0,"));
        assertTrue(lines.get(499).startsWith("{\"tick\":499,"));
        assertEquals(Files.size(recorder.runFile(id)), summary.bytes());
    }

    @Test
    void outsideARunTickSamplesAreDroppedAndDiscreteEventsGoToTheIdleFile() throws Exception {
        recorder.emit(event(1, "tick"));
        recorder.emit(event(2, "join"));
        recorder.startRun(new RunId("r1"));
        recorder.stopRun();
        recorder.close();
        List<String> idle = Files.readAllLines(dir.resolve("idle.jsonl"));
        assertEquals(1, idle.size());
        assertTrue(idle.get(0).contains("\"type\":\"join\""));
    }

    @Test
    void eventsAfterStopDoNotLandInTheClosedRun() throws Exception {
        RunId id = new RunId("r1");
        recorder.startRun(id);
        recorder.emit(event(1, "damage"));
        recorder.stopRun();
        recorder.emit(event(2, "damage"));
        recorder.startRun(new RunId("r2"));
        recorder.stopRun();
        assertEquals(1, Files.readAllLines(recorder.runFile(id)).size());
    }

    @Test
    void aSecondRunWhileOneIsOpenOrAReusedIdIsRefused() throws Exception {
        recorder.startRun(new RunId("r1"));
        assertThrows(IllegalStateException.class, () -> recorder.startRun(new RunId("r2")));
        recorder.stopRun();
        assertThrows(IllegalStateException.class, () -> recorder.startRun(new RunId("r1")));
        assertThrows(IllegalStateException.class, recorder::stopRun);
    }

    @Test
    void aFullQueueDropsAndCountsInsteadOfBlocking() throws Exception {
        Recorder small = new Recorder(dir.resolve("small"), 10, Logger.getAnonymousLogger());
        try {
            small.startRun(new RunId("r1"));
            for (int i = 0; i < 200_000; i++) {
                small.emit(event(i, "damage"));
            }
            Recorder.RunSummary summary = small.stopRun();
            assertTrue(small.dropped() > 0);
            assertEquals(200_000, summary.events() + small.dropped());
            assertFalse(summary.events() == 0);
        } finally {
            small.close();
        }
    }

    @Test
    void eventsReachTheFileWithoutAStopWithinAFewHundredMillis() throws Exception {
        RunId id = new RunId("r1");
        recorder.startRun(id);
        for (int i = 0; i < 50; i++) {
            recorder.emit(event(i, "tick"));
            Thread.sleep(20);
        }
        assertTrue(Files.readAllLines(recorder.runFile(id)).size() >= 30);
        recorder.stopRun();
    }
}
