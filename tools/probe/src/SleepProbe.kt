import java.util.concurrent.locks.LockSupport
import kotlin.math.ceil
import org.lwjgl.system.JNI
import org.lwjgl.system.MemoryStack
import org.lwjgl.system.MemoryUtil
import org.lwjgl.system.macosx.DynamicLinkLoader

/** No AppKit or GLFW initialization. Compare Java parking and POSIX nanosleep on macOS. */
object SleepProbe {
    @JvmStatic
    fun main(args: Array<String>) {
        val role = System.getProperty("clef.sleepProbe.role")?.toIntOrNull() ?: -1
        if (role >= 0) {
            val setpriority = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "setpriority")
            val getpriority = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "getpriority")
            println(
                """{"role_requested":%d,"setpriority_rc":%d,"role_after":%d}"""
                    .format(
                        role,
                        JNI.invokeI(6, 0, role, setpriority),
                        JNI.invokeI(6, 0, getpriority),
                    )
            )
        }
        if (System.getProperty("clef.sleepProbe.qos").toBoolean()) {
            val qos = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "pthread_set_qos_class_self_np")
            println("""{"qos_rc":%d}""".format(JNI.invokeI(0x21, 0, qos)))
        }
        val nanosleep = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "nanosleep")
        for (nativeSleep in booleanArrayOf(false, true)) {
            val times = LongArray(1000)
            var n = 0
            val until = System.nanoTime() + 3_000_000_000L
            MemoryStack.stackPush().use { stack ->
                val request = stack.malloc(16)
                request.putLong(0, 0).putLong(8, 5_000_000)
                while (System.nanoTime() < until && n < times.size) {
                    val start = System.nanoTime()
                    if (nativeSleep) {
                        val rc = JNI.invokePPI(MemoryUtil.memAddress(request), 0L, nanosleep)
                        check(rc == 0) { "nanosleep rc=$rc" }
                    } else {
                        LockSupport.parkNanos(5_000_000)
                    }
                    times[n++] = System.nanoTime() - start
                }
            }
            times.sort(0, n)
            println(
                """{"mode":"%s","requested_ms":5,"calls":%d,"p50_ms":%.3f,"p95_ms":%.3f,"max_ms":%.3f}"""
                    .format(
                        if (nativeSleep) "nanosleep" else "parkNanos",
                        n,
                        times[n / 2] / 1e6,
                        times[ceil(n * 0.95).toInt() - 1] / 1e6,
                        times[n - 1] / 1e6,
                    )
            )
        }
    }
}
