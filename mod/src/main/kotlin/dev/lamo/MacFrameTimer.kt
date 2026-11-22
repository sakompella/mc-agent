package dev.lamo

import java.nio.ByteBuffer
import org.lwjgl.system.JNI
import org.lwjgl.system.MemoryStack
import org.lwjgl.system.MemoryUtil
import org.lwjgl.system.macosx.DynamicLinkLoader

/** Blocking, minimal-coalescing macOS frame timer. No AppKit calls and no busy waiting. */
class MacFrameTimer : AutoCloseable {
    private val kevent = symbol("kevent")
    private val close = symbol("close")
    private val error = symbol("__error")
    private var descriptor = JNI.invokeI(symbol("kqueue"))

    init {
        check(descriptor >= 0) { "Frame timer kqueue failed" }
    }

    fun sleep(nanos: Long) {
        if (nanos <= 0) return
        check(descriptor >= 0) { "Frame timer is closed" }
        val deadline = System.nanoTime() + nanos
        MemoryStack.stackPush().use { stack ->
            val change = stack.calloc(EVENT_BYTES)
            val event = stack.calloc(EVENT_BYTES)
            change.putLong(IDENT_OFFSET, 1L).putShort(FILTER_OFFSET, EVFILT_TIMER).putShort(FLAGS_OFFSET, EV_ADD_ONESHOT)
            change.putInt(FFLAGS_OFFSET, NOTE_NSECONDS_CRITICAL).putLong(DATA_OFFSET, nanos)
            awaitTimer(change, event, deadline)
        }
    }

    private fun awaitTimer(change: ByteBuffer, event: ByteBuffer, deadline: Long) {
        // JNI has no int,pointer,int,pointer,int,pointer overload. On Darwin's supported
        // 64-bit ABIs, passing the fd in a pointer-sized register preserves its low 32 bits.
        while (true) {
            val result = JNI.invokePPPPI(descriptor.toLong(), MemoryUtil.memAddress(change), 1, MemoryUtil.memAddress(event), 1, 0L, kevent)
            val errno = if (result < 0) MemoryUtil.memGetInt(JNI.invokeP(error)) else 0
            if (result < 0 && errno == EINTR) {
                val remaining = deadline - System.nanoTime()
                if (remaining <= 0) return
                change.putLong(DATA_OFFSET, remaining)
            } else {
                check(result == 1 && event.getShort(FLAGS_OFFSET).toInt() and EV_ERROR == 0) {
                    "Frame timer kevent failed: result=$result errno=$errno event_error=${event.getLong(DATA_OFFSET)}"
                }
                return
            }
        }
    }

    override fun close() {
        if (descriptor >= 0) {
            JNI.invokeI(descriptor, close)
            descriptor = -1
        }
    }

    private companion object {
        // Darwin sys/event.h. kevent is packed to 4-byte alignment on both macOS architectures.
        const val EVENT_BYTES = 32
        const val IDENT_OFFSET = 0
        const val FILTER_OFFSET = 8
        const val FLAGS_OFFSET = 10
        const val FFLAGS_OFFSET = 12
        const val DATA_OFFSET = 16
        const val EVFILT_TIMER: Short = -7
        const val EV_ADD_ONESHOT: Short = 0x0011
        const val EV_ERROR = 0x4000
        const val NOTE_NSECONDS_CRITICAL = 0x00000004 or 0x00000020
        const val EINTR = 4

        fun symbol(name: String): Long {
            val address = DynamicLinkLoader.dlsym(DynamicLinkLoader.RTLD_DEFAULT, name)
            check(address != 0L) { "Missing macOS symbol: $name" }
            return address
        }
    }
}
