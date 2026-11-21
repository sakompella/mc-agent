package dev.lamo

import net.minecraft.client.Minecraft

/**
 * The glue between vanilla's subtitle overlay and the bridge. [SubtitleOverlayMixin] hands it each row the overlay draws, as it draws it. [frameDrawn] closes
 * the frame on the render thread and gives the rows to [buffer] while a client wants them (a request of `GET /subtitles` within the lease); while one does, it
 * also turns the client's subtitle option on, and puts it back when the lease ends. With the option off the overlay draws nothing, so nothing is recorded.
 * Sounds, their sources and their positions are never read: only what the overlay draws.
 */
internal object SubtitleCapture {
    val buffer = SubtitleBuffer(ChatBridge.boot)
    val lease = ReadLease<Unit>("Subtitles")

    private val timer = ReadTimer("Subtitles")
    private val drawing = ArrayList<SubtitleRow>()
    private var cue: SubtitleCue? = null
    private var optionForced = false

    /** The overlay drew an arrow, [arrow] being `<` or `>`, before the text of its row. */
    @JvmStatic
    fun arrowDrawn(arrow: String) {
        cue = if (arrow == "<") SubtitleCue.LEFT else SubtitleCue.RIGHT
    }

    /** The overlay drew a row's text, after its arrow if it drew one. */
    @JvmStatic
    fun rowDrawn(text: String) {
        if (lease.wanted(System.nanoTime())) drawing.add(SubtitleRow(text, cue))
        cue = null
    }

    /** Render thread, once for each drawn frame, after the overlay drew. */
    fun frameDrawn(mc: Minecraft, now: Long) {
        val option = mc.options.showSubtitles()
        if (!lease.wanted(now)) {
            drawing.clear()
            if (optionForced) {
                option.set(false)
                optionForced = false
            }
            return
        }
        if (!option.get()) {
            option.set(true)
            optionForced = true
        }
        timer.time { buffer.frame(drawing) }
        drawing.clear()
    }
}
