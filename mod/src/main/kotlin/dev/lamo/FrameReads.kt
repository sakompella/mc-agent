package dev.lamo

import java.util.concurrent.atomic.AtomicLong

/** `frame=<X-Frame-Id>` in a read's query: a frame id has no sign, no leading zero and at most 19 digits. The one group is the id. */
internal const val FRAME_PARAM = "frame=(0|[1-9][0-9]{0,18})"

/** The read of the frame [frameId] (the frame's X-Frame-Id), computed at System.nanoTime [computedAt]. */
internal class FrameRead<T>(val frameId: Long, val computedAt: Long, val report: T)

/** Which reads of one kind are kept and which one may be served: only a frame's own, and never one older than the lease. */
internal object FrameReads {
    /** Enough for the frame in flight and the newest published one, with room for a slow client. */
    const val KEPT = 8

    /** How long one request keeps reads computed for captured frames, and the oldest read that is served. */
    const val LEASE_NS = 2_000_000_000L

    fun <T> added(reads: List<FrameRead<T>>, read: FrameRead<T>) = (reads + read).takeLast(KEPT)

    fun <T> forFrame(reads: List<FrameRead<T>>, frameId: Long, now: Long) = reads.lastOrNull { it.frameId == frameId && now - it.computedAt <= LEASE_NS }

    /** The later of two System.nanoTime deadlines, so a request never shortens a lease another one gave. */
    fun later(a: Long, b: Long) = if (b - a > 0) b else a
}

/**
 * One kind of read (the height grid, the crosshair, the entities in view) with its own lease. The render thread adds reads while a client has asked for this
 * kind lately and lets them go otherwise, so it costs nothing while nobody asks; HTTP threads only ask.
 */
internal class ReadLease<T>(val name: String, now: Long = System.nanoTime()) {
    @Volatile
    var kept: List<FrameRead<T>> = emptyList()
        private set

    private val wantedUntil = AtomicLong(now)

    /** Render thread only: whether a failure of this read has been logged since it last worked. */
    var failureLogged = false

    fun wanted(now: Long) = now - wantedUntil.get() <= 0

    fun add(read: FrameRead<T>) {
        kept = FrameReads.added(kept, read)
    }

    fun lapse() {
        kept = emptyList()
    }

    /** Pushes the lease out: somebody asks for this kind of read now. */
    fun want(now: Long) {
        wantedUntil.accumulateAndGet(now + FrameReads.LEASE_NS, FrameReads::later)
    }

    /** A request for the read of [frame]: pushes the lease out and returns that frame's read, or null while there is none. */
    fun request(frame: Long, now: Long): FrameRead<T>? {
        want(now)
        return FrameReads.forFrame(kept, frame, now)
    }
}
