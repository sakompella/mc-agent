import java.util.Arrays;
import java.util.concurrent.locks.LockSupport;
import org.lwjgl.system.JNI;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.system.MemoryUtil;
import org.lwjgl.system.macosx.DynamicLinkLoader;

/** No AppKit or GLFW initialization. Compare Java parking and POSIX nanosleep on macOS. */
public final class SleepProbe {
    public static void main(String[] args) {
        int role = Integer.getInteger("clef.sleepProbe.role", -1);
        if (role >= 0) {
            long setpriority = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "setpriority");
            long getpriority = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "getpriority");
            System.out.printf("{\"role_requested\":%d,\"setpriority_rc\":%d,\"role_after\":%d}%n", role,
                JNI.invokeI(6, 0, role, setpriority), JNI.invokeI(6, 0, getpriority));
        }
        if (Boolean.getBoolean("clef.sleepProbe.qos")) {
            long qos = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "pthread_set_qos_class_self_np");
            System.out.printf("{\"qos_rc\":%d}%n", JNI.invokeI(0x21, 0, qos));
        }
        long fn = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, "nanosleep");
        for (boolean nativeSleep : new boolean[]{false, true}) {
            long[] times = new long[1000];
            int n = 0;
            long until = System.nanoTime() + 3_000_000_000L;
            try (MemoryStack stack = MemoryStack.stackPush()) {
                var request = stack.malloc(16);
                request.putLong(0, 0).putLong(8, 5_000_000);
                while (System.nanoTime() < until && n < times.length) {
                    long start = System.nanoTime();
                    if (nativeSleep) {
                        int rc = JNI.invokePPI(MemoryUtil.memAddress(request), 0L, fn);
                        if (rc != 0) throw new IllegalStateException("nanosleep rc=" + rc);
                    } else LockSupport.parkNanos(5_000_000);
                    times[n++] = System.nanoTime() - start;
                }
            }
            Arrays.sort(times, 0, n);
            System.out.printf("{\"mode\":\"%s\",\"requested_ms\":5,\"calls\":%d,\"p50_ms\":%.3f,\"p95_ms\":%.3f,\"max_ms\":%.3f}%n",
                nativeSleep ? "nanosleep" : "parkNanos", n, times[n/2]/1e6, times[(int)Math.ceil(n*0.95)-1]/1e6, times[n-1]/1e6);
        }
    }
}
