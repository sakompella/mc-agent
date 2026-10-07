import java.util.Arrays;
import org.lwjgl.system.JNI;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.system.MemoryUtil;
import org.lwjgl.system.macosx.DynamicLinkLoader;

/** Compare normal and minimal-coalescing kqueue timers without AppKit or GLFW. */
public final class TimerProbe {
    public static void main(String[] args) {
        long kqueue = symbol("kqueue"), kevent = symbol("kevent"), close = symbol("close");
        int fd = JNI.invokeI(kqueue);
        if (fd < 0) throw new IllegalStateException("kqueue failed");
        try (MemoryStack stack = MemoryStack.stackPush()) {
            var change = stack.calloc(32);
            var event = stack.calloc(32);
            change.putLong(0, 1).putShort(8, (short)-7).putShort(10, (short)0x11).putLong(16, 5_000_000);
            for (boolean critical : new boolean[]{false, true}) {
                change.putInt(12, 4 | (critical ? 0x20 : 0));
                long[] times = new long[1000];
                int n = 0;
                long until = System.nanoTime() + 3_000_000_000L;
                while (System.nanoTime() < until && n < times.length) {
                    long start = System.nanoTime();
                    int rc = JNI.invokePPPPI((long)fd, MemoryUtil.memAddress(change), 1,
                        MemoryUtil.memAddress(event), 1, 0L, kevent);
                    if (rc != 1 || (event.getShort(10) & 0x4000) != 0)
                        throw new IllegalStateException("kevent rc=" + rc + " error=" + event.getLong(16));
                    times[n++] = System.nanoTime() - start;
                }
                Arrays.sort(times, 0, n);
                System.out.printf("{\"mode\":\"%s\",\"requested_ms\":5,\"calls\":%d,\"p50_ms\":%.3f,\"p95_ms\":%.3f,\"max_ms\":%.3f}%n",
                    critical ? "kqueue-critical" : "kqueue-normal", n, times[n/2]/1e6, times[(int)Math.ceil(n*0.95)-1]/1e6, times[n-1]/1e6);
            }
        } finally { JNI.invokeI(fd, close); }
    }
    static long symbol(String name) {
        long fn = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, name);
        if (fn == 0) throw new IllegalStateException("Missing " + name);
        return fn;
    }
}
