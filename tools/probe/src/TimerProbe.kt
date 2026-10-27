import kotlin.math.ceil
import org.lwjgl.system.JNI
import org.lwjgl.system.MemoryStack
import org.lwjgl.system.MemoryUtil
import org.lwjgl.system.macosx.DynamicLinkLoader

/** Compare normal and minimal-coalescing kqueue timers without AppKit or GLFW. */
object TimerProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        val kqueue = symbol("kqueue")
        val kevent = symbol("kevent")
        val close = symbol("close")
        val fd = JNI.invokeI(kqueue)
        check(fd >= 0) { "kqueue failed" }
        try {
            MemoryStack.stackPush().use { stack ->
                val change = stack.calloc(32)
                val event = stack.calloc(32)
                change.putLong(0, 1).putShort(8, (-7).toShort()).putShort(10, 0x11).putLong(16, 5_000_000)
                for (critical in booleanArrayOf(false, true)) {
                    change.putInt(12, 4 or (if (critical) 0x20 else 0))
                    val times = LongArray(1000)
                    var n = 0
                    val until = System.nanoTime() + 3_000_000_000L
                    while (System.nanoTime() < until && n < times.size) {
                        val start = System.nanoTime()
                        val rc =
                            JNI.invokePPPPI(
                                fd.toLong(),
                                MemoryUtil.memAddress(change),
                                1,
                                MemoryUtil.memAddress(event),
                                1,
                                0L,
                                kevent,
                            )
                        check(rc == 1 && (event.getShort(10).toInt() and 0x4000) == 0) { "kevent rc=$rc error=${event.getLong(16)}" }
                        times[n++] = System.nanoTime() - start
                    }
                    times.sort(0, n)
                    println(
                        """{"mode":"%s","requested_ms":5,"calls":%d,"p50_ms":%.3f,"p95_ms":%.3f,"max_ms":%.3f}"""
                            .format(
                                if (critical) "kqueue-critical" else "kqueue-normal",
                                n,
                                times[n / 2] / 1e6,
                                times[ceil(n * 0.95).toInt() - 1] / 1e6,
                                times[n - 1] / 1e6,
                            )
                    )
                }
            }
        } finally {
            JNI.invokeI(fd, close)
        }
    }

    private fun symbol(name: String): Long {
        val address = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, name)
        check(address != 0L) { "Missing $name" }
        return address
    }
}
