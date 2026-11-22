package dev.lamo

import java.util.concurrent.atomic.AtomicLong

/** How fast the hidden client's loop runs and how often it draws a frame when nothing asks for one (lamo.json `render_on_demand`). */
internal data class RenderOnDemand(val loopFps: Int, val baselineFps: Int) {
    init {
        require(loopFps in 15..250 && baselineFps in 1..loopFps) { "Invalid render_on_demand" }
    }
}

/**
 * Which loop cycles draw a frame. A cycle draws when an input was applied since the last drawn frame, when the open screen is not the one last drawn, when a
 * reader wants a newer frame, or when the last drawn frame is a baseline period old; otherwise it skips drawing and the last frame stays.
 */
internal class RenderDemand(val settings: RenderOnDemand) {
    enum class Reason {
        INPUT,
        SCREEN,
        WANTED,
        BASELINE,
    }

    private val baselineNanos = NANOS_PER_SECOND / settings.baselineFps
    private var lastDrawnAt: Long? = null
    private var lastDrawnScreen: Long? = null
    private var inputPending = false
    @Volatile private var wanted = false
    private var secondStart: Long? = null
    private var drawsThisSecond = 0

    /** Frames drawn in the last whole second. */
    @Volatile
    var drawnPerSecond = 0
        private set

    private val drawn = Reason.entries.associateWith { AtomicLong() }
    private val skipped = AtomicLong()
    private val waits = AtomicLong()
    private val waitNanos = AtomicLong()

    /** Render thread, at the client tick that applied an input. */
    fun inputApplied() {
        inputPending = true
    }

    /** Any thread: a reader asks for a frame newer than the last one. */
    fun want() {
        wanted = true
    }

    /** Render thread, once per loop cycle after its ticks, with the open screen's number: why this cycle draws, or null when it skips drawing. */
    fun decide(now: Long, screenId: Long): Reason? {
        val start = secondStart ?: now.also { secondStart = it }
        if (now - start >= NANOS_PER_SECOND) {
            drawnPerSecond = drawsThisSecond
            drawsThisSecond = 0
            secondStart = now
        }
        val last = lastDrawnAt
        val reason =
            when {
                inputPending -> Reason.INPUT
                screenId != lastDrawnScreen -> Reason.SCREEN
                wanted -> Reason.WANTED
                last == null || now - last >= baselineNanos -> Reason.BASELINE
                else -> null
            }
        if (reason == null) {
            skipped.incrementAndGet()
            return null
        }
        inputPending = false
        wanted = false
        lastDrawnAt = now
        lastDrawnScreen = screenId
        drawsThisSecond++
        drawn.getValue(reason).incrementAndGet()
        return reason
    }

    fun waited(nanos: Long) {
        waits.incrementAndGet()
        waitNanos.addAndGet(nanos)
    }

    fun snapshot(): Map<String, Any> {
        val waitCount = waits.get()
        return drawn.entries.associate { (reason, count) -> "drawn_${reason.name.lowercase()}" to count.get() } +
            mapOf(
                "draws_skipped" to skipped.get(),
                "fresh_frame_waits" to waitCount,
                "fresh_frame_wait_mean_ms" to if (waitCount == 0L) 0.0 else waitNanos.get() / NANOS_PER_MS / waitCount,
            )
    }

    fun reset() {
        (drawn.values + listOf(skipped, waits, waitNanos)).forEach { it.set(0) }
    }
}
