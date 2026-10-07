package dev.clef.bridge;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class HiddenModeTest {
    @Test
    void onlyExactTrueEnables() {
        assertTrue(HiddenMode.parseEnabled("true"));
        assertFalse(HiddenMode.parseEnabled("false"));
        assertFalse(HiddenMode.parseEnabled(null));
    }

    @Test
    void disabledWithoutProperty() {
        // The test JVM does not set -Dclef.hidden, so every mixin hook must be a no-op.
        assertFalse(HiddenMode.enabled());
    }
}
