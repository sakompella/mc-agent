package dev.clef.bridge;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Keys the bridge holds down, each with an optional deadline. Pure bookkeeping, time is passed in.
 * {@link #expire} returns the keys to release: those past their deadline, and all of them when no
 * input request arrived within {@link #WATCHDOG_MS}.
 */
final class HoldExpiry {
    static final long WATCHDOG_MS = 3000;
    private static final long NO_DEADLINE = Long.MAX_VALUE;

    private final Map<String, Long> deadlineByKey = new HashMap<>();
    private long lastInputMs;

    HoldExpiry(long nowMs) {
        lastInputMs = nowMs;
    }

    Set<String> held() {
        return deadlineByKey.keySet();
    }

    void noteInput(long nowMs) {
        lastInputMs = nowMs;
    }

    /** Holds the key, or moves its deadline if it is already held. Returns true if it was not held. */
    boolean hold(String key, long nowMs, long holdMs) {
        long deadline = holdMs > 0 ? nowMs + holdMs : NO_DEADLINE;
        return deadlineByKey.put(key, deadline) == null;
    }

    void release(String key) {
        deadlineByKey.remove(key);
    }

    void releaseAll() {
        deadlineByKey.clear();
    }

    List<String> expire(long nowMs) {
        boolean stalled = nowMs - lastInputMs > WATCHDOG_MS;
        List<String> expired = new ArrayList<>();
        deadlineByKey.entrySet().removeIf(e -> {
            boolean due = stalled || nowMs >= e.getValue();
            if (due) expired.add(e.getKey());
            return due;
        });
        return expired;
    }
}
