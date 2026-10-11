package dev.lamo

/** The height grid of the frame [frameId] (the frame's X-Frame-Id), computed at System.nanoTime [computedAt]. */
internal class FrameGrid(val frameId: Long, val computedAt: Long, val report: HeightGridReport)

/** Which height grids are kept and which one may be served: only a frame's own, and never one older than the lease. */
internal object FrameGrids {
    /** Enough for the frame in flight and the newest published one, with room for a slow client. */
    const val KEPT = 8

    /** How long one GET /height-grid keeps grids computed for captured frames, and the oldest grid that is served. */
    const val LEASE_NS = 2_000_000_000L

    fun added(grids: List<FrameGrid>, grid: FrameGrid) = (grids + grid).takeLast(KEPT)

    fun forFrame(grids: List<FrameGrid>, frameId: Long, now: Long) = grids.lastOrNull { it.frameId == frameId && now - it.computedAt <= LEASE_NS }

    /** The later of two System.nanoTime deadlines, so a request never shortens a lease another one gave. */
    fun later(a: Long, b: Long) = if (b - a > 0) b else a
}
