package dev.clef.lamo;

import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.LongAdder;

/** Main-thread time spent capturing values for the hot paths (tick samples and block-crossing moves). */
final class CaptureCost {
    private final LongAdder calls = new LongAdder();
    private final LongAdder nanos = new LongAdder();
    private final AtomicLong maxNanos = new AtomicLong();

    long start() {
        return System.nanoTime();
    }

    void stop(long startedNanos) {
        long elapsed = System.nanoTime() - startedNanos;
        calls.increment();
        nanos.add(elapsed);
        maxNanos.accumulateAndGet(elapsed, Math::max);
    }

    void reset() {
        calls.reset();
        nanos.reset();
        maxNanos.set(0);
    }

    Map<String, Object> snapshot() {
        long n = calls.sum();
        return Fields.of("calls", n, "mean_us", n == 0 ? 0.0 : nanos.sum() / 1000.0 / n, "max_us", maxNanos.get() / 1000.0);
    }
}
