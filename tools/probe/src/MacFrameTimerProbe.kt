package dev.lamo

import java.lang.management.ManagementFactory
import kotlin.math.ceil

/** Exercise the production timer without AppKit or GLFW, including its close contract. */
object MacFrameTimerProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        val cpu = ManagementFactory.getThreadMXBean()
        val cpuStart = cpu.currentThreadCpuTime
        val start = System.nanoTime()
        val overshoot = LongArray(1000)
        var n = 0
        val timer = MacFrameTimer()
        try {
            while (System.nanoTime() - start < 3_000_000_000L) {
                val request = (1 + n % 30) * 1_000_000L
                val before = System.nanoTime()
                timer.sleep(request)
                val actual = System.nanoTime() - before
                if (actual < request) throw AssertionError("Timer returned before deadline")
                overshoot[n++] = actual - request
            }
        } finally {
            timer.close()
        }
        timer.close()
        try {
            timer.sleep(1_000_000)
            throw AssertionError("Closed timer accepted sleep")
        } catch (_: IllegalStateException) {}
        overshoot.sort(0, n)
        val percent = 100.0 * (cpu.currentThreadCpuTime - cpuStart) / (System.nanoTime() - start)
        println(
            """{"mode":"production-timer","calls":%d,"overshoot_p50_ms":%.3f,"overshoot_p95_ms":%.3f,"thread_cpu_percent":%.3f}"""
                .format(
                    n,
                    overshoot[n / 2] / 1e6,
                    overshoot[ceil(n * .95).toInt() - 1] / 1e6,
                    percent,
                )
        )
    }
}
