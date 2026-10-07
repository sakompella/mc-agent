package dev.clef.bridge;

import org.lwjgl.system.JNI;
import org.lwjgl.system.MemoryStack;
import org.lwjgl.system.MemoryUtil;
import org.lwjgl.system.macosx.DynamicLinkLoader;

/** Blocking, minimal-coalescing macOS frame timer. No AppKit calls and no busy waiting. */
final class MacFrameTimer implements AutoCloseable {
    // Darwin sys/event.h. kevent is packed to 4-byte alignment on both macOS architectures.
    static final int EVENT_BYTES = 32;
    static final short EVFILT_TIMER = -7;
    static final short EV_ADD_ONESHOT = 0x0011;
    static final int EV_ERROR = 0x4000;
    static final int NOTE_NSECONDS_CRITICAL = 0x00000004 | 0x00000020;
    private final long kevent = symbol("kevent");
    private final long close = symbol("close");
    private final long error = symbol("__error");
    private int descriptor = JNI.invokeI(symbol("kqueue"));

    MacFrameTimer() {
        if (descriptor < 0) throw new IllegalStateException("Frame timer kqueue failed");
    }

    void sleep(long nanos) {
        if (nanos <= 0) return;
        if (descriptor < 0) throw new IllegalStateException("Frame timer is closed");
        long deadline = System.nanoTime() + nanos;
        try (MemoryStack stack = MemoryStack.stackPush()) {
            var change = stack.calloc(EVENT_BYTES);
            var event = stack.calloc(EVENT_BYTES);
            change.putLong(0, 1).putShort(8, EVFILT_TIMER).putShort(10, EV_ADD_ONESHOT)
                .putInt(12, NOTE_NSECONDS_CRITICAL).putLong(16, nanos);
            // JNI has no int,pointer,int,pointer,int,pointer overload. On Darwin's supported
            // 64-bit ABIs, passing the fd in a pointer-sized register preserves its low 32 bits.
            while (true) {
                int result = JNI.invokePPPPI((long) descriptor, MemoryUtil.memAddress(change), 1,
                    MemoryUtil.memAddress(event), 1, 0L, kevent);
                int errno = result < 0 ? MemoryUtil.memGetInt(JNI.invokeP(error)) : 0;
                if (result < 0 && errno == 4) { // EINTR: retain the original deadline.
                    long remaining = deadline - System.nanoTime();
                    if (remaining <= 0) return;
                    change.putLong(16, remaining);
                    continue;
                }
                if (result != 1 || (event.getShort(10) & EV_ERROR) != 0) {
                    throw new IllegalStateException("Frame timer kevent failed: result=" + result
                        + " errno=" + errno + " event_error=" + event.getLong(16));
                }
                return;
            }
        }
    }

    @Override public void close() {
        if (descriptor >= 0) {
            JNI.invokeI(descriptor, close);
            descriptor = -1;
        }
    }

    private static long symbol(String name) {
        long address = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, name);
        if (address == 0) throw new IllegalStateException("Missing macOS symbol: " + name);
        return address;
    }
}
