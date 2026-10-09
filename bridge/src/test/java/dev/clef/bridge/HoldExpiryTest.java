package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.*;

import java.util.List;
import org.junit.jupiter.api.Test;

class HoldExpiryTest {
    @Test
    void keyExpiresAtItsDeadline() {
        HoldExpiry holds = new HoldExpiry(0);
        assertTrue(holds.hold("forward", 100, 250));
        assertEquals(List.of(), holds.expire(349));
        assertEquals(List.of("forward"), holds.expire(350));
        assertTrue(holds.held().isEmpty());
    }

    @Test
    void holdWithoutDeadlineLastsUntilTheWatchdog() {
        HoldExpiry holds = new HoldExpiry(0);
        holds.hold("forward", 0, 0);
        assertEquals(List.of(), holds.expire(HoldExpiry.WATCHDOG_MS));
        assertEquals(List.of("forward"), holds.expire(HoldExpiry.WATCHDOG_MS + 1));
    }

    @Test
    void watchdogReleasesKeysWithFarDeadlines() {
        HoldExpiry holds = new HoldExpiry(0);
        holds.hold("forward", 0, InputRequest.MAX_HOLD_MS);
        holds.hold("jump", 0, 0);
        assertEquals(2, holds.expire(HoldExpiry.WATCHDOG_MS + 1).size());
    }

    @Test
    void inputResetsTheWatchdog() {
        HoldExpiry holds = new HoldExpiry(0);
        holds.hold("forward", 0, 0);
        holds.noteInput(HoldExpiry.WATCHDOG_MS);
        assertEquals(List.of(), holds.expire(2 * HoldExpiry.WATCHDOG_MS));
    }

    @Test
    void holdingAgainMovesTheDeadline() {
        HoldExpiry holds = new HoldExpiry(0);
        assertTrue(holds.hold("forward", 0, 250));
        assertFalse(holds.hold("forward", 200, 250));
        assertEquals(List.of(), holds.expire(300));
        assertEquals(List.of("forward"), holds.expire(450));
    }

    @Test
    void explicitReleaseForgetsTheDeadline() {
        HoldExpiry holds = new HoldExpiry(0);
        holds.hold("forward", 0, 250);
        holds.release("forward");
        assertEquals(List.of(), holds.expire(1000));
    }
}
