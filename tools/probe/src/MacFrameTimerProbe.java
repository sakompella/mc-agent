package dev.clef.bridge;

import java.lang.management.ManagementFactory;
import java.util.Arrays;

/** Exercise the production timer without AppKit or GLFW, including its close contract. */
public final class MacFrameTimerProbe {
    public static void main(String[] args) {
        var cpu = ManagementFactory.getThreadMXBean();
        long cpuStart = cpu.getCurrentThreadCpuTime();
        long start = System.nanoTime();
        long[] overshoot = new long[1000];
        int n = 0;
        MacFrameTimer timer = new MacFrameTimer();
        try {
            while (System.nanoTime() - start < 3_000_000_000L) {
                long request = (1 + n % 30) * 1_000_000L;
                long before = System.nanoTime();
                timer.sleep(request);
                long actual = System.nanoTime() - before;
                if (actual < request) throw new AssertionError("Timer returned before deadline");
                overshoot[n++] = actual - request;
            }
        } finally { timer.close(); }
        timer.close();
        try {
            timer.sleep(1_000_000);
            throw new AssertionError("Closed timer accepted sleep");
        } catch (IllegalStateException expected) { }
        Arrays.sort(overshoot, 0, n);
        double percent = 100.0 * (cpu.getCurrentThreadCpuTime() - cpuStart) / (System.nanoTime() - start);
        System.out.printf("{\"mode\":\"production-timer\",\"calls\":%d,\"overshoot_p50_ms\":%.3f,\"overshoot_p95_ms\":%.3f,\"thread_cpu_percent\":%.3f}%n",
            n, overshoot[n/2]/1e6, overshoot[(int)Math.ceil(n*.95)-1]/1e6, percent);
    }
}
