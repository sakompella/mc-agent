package dev.clef.bridge;

import java.util.Locale;
import java.util.concurrent.locks.LockSupport;

/** Hidden-mode sleep only. The macOS timer is allocated lazily on the render thread. */
public final class HiddenFrameLimiter {
    private static final boolean MAC = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("mac");
    private static MacFrameTimer timer;

    private HiddenFrameLimiter() {}

    public static synchronized void sleep(long nanos) {
        if (nanos <= 0) return;
        if (!HiddenMode.enabled()) throw new IllegalStateException("Hidden frame limiter requires hidden mode");
        long start = System.nanoTime();
        if (MAC) {
            if (timer == null) timer = new MacFrameTimer();
            timer.sleep(nanos);
        } else LockSupport.parkNanos(nanos);
        LimiterStats.record(nanos, System.nanoTime() - start);
    }

    static synchronized void close() {
        if (timer != null) { timer.close(); timer = null; }
    }
}
