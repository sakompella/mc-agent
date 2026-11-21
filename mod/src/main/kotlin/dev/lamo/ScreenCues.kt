package dev.lamo

import java.util.EnumSet
import kotlin.math.ceil

/** A full-screen effect the game draws over the world. */
enum class Overlay(val wire: String) {
    FIRE("fire"),
    WATER("water"),
    POWDER_SNOW("powder_snow"),
    IN_WALL("in_wall"),
    PORTAL("portal"),
}

/** The attack indicator as drawn, [eighths] of its bar filled, 0 to 8, at the crosshair or beside the hotbar. */
class AttackCue(val where: Where, val eighths: Int) {
    enum class Where(val wire: String) {
        CROSSHAIR("crosshair"),
        HOTBAR("hotbar"),
    }

    init {
        require(eighths in 0..Cues.EIGHTHS) { "an eighth count is 0 to ${Cues.EIGHTHS}" }
    }

    fun wire(): Map<String, Any> = mapOf("where" to where.wire, "eighths" to eighths)
}

/** A furnace screen's flame and arrow as drawn: eighths, 1 to 8, each present only while the screen draws it. */
class FurnaceCue(val flame: Int?, val arrow: Int?) {
    init {
        require(flame == null || flame in 1..Cues.EIGHTHS) { "a drawn flame is 1 to ${Cues.EIGHTHS} eighths" }
        require(arrow == null || arrow in 1..Cues.EIGHTHS) { "a drawn arrow is 1 to ${Cues.EIGHTHS} eighths" }
    }

    fun wire(): Map<String, Any> = buildMap {
        flame?.let { put("flame", it) }
        arrow?.let { put("arrow", it) }
    }

    companion object {
        private const val FLAME_PIXELS = 14
        private const val ARROW_PIXELS = 24

        /**
         * What the furnace screen draws from its menu's own numbers, as it draws them: the flame only while the fuel burns, [FLAME_PIXELS] tall at the most,
         * and the arrow [ARROW_PIXELS] wide at the most and nothing at 0. Null when neither is drawn.
         */
        fun drawn(lit: Boolean, litProgress: Float, burnProgress: Float): FurnaceCue? {
            val flame = if (lit) Cues.eighths(ceil(litProgress * (FLAME_PIXELS - 1)).toInt() + 1, FLAME_PIXELS).coerceAtLeast(1) else null
            val arrowPixels = ceil(burnProgress * ARROW_PIXELS).toInt()
            val arrow = if (arrowPixels > 0) Cues.eighths(arrowPixels, ARROW_PIXELS).coerceAtLeast(1) else null
            return if (flame == null && arrow == null) null else FurnaceCue(flame, arrow)
        }
    }
}

/**
 * What GET /screen-cues may say (ADR-0030, drawn action cues): the action cues the frame draws, each absent while it is not drawn. This class and [AttackCue]
 * and [FurnaceCue] are the whole allow-list. No coordinates, no hidden timer, no health, no cooldown unless the indicator is on the screen.
 */
class ScreenCuesReport(
    /** The crack stage, 0 to 9, drawn on the block under the crosshair. */
    val crack: Int?,
    val attack: AttackCue?,
    val overlays: Set<Overlay>,
    val furnace: FurnaceCue?,
    /** The action bar's text, as drawn, at most [Cues.MAX_TEXT] characters. */
    val actionBar: String?,
    val title: String?,
    val subtitle: String?,
) {
    init {
        require(crack == null || crack in 0..Cues.MAX_CRACK) { "a crack stage is 0 to ${Cues.MAX_CRACK}" }
        require(listOfNotNull(actionBar, title, subtitle).all { it.length <= Cues.MAX_TEXT }) { "a text is at most ${Cues.MAX_TEXT} characters" }
    }

    fun wire(): Map<String, Any> = buildMap {
        crack?.let { put("crack", it) }
        attack?.let { put("attack", it.wire()) }
        if (overlays.isNotEmpty()) put("overlays", Overlay.entries.filter { it in overlays }.map { it.wire })
        furnace?.let { put("furnace", it.wire()) }
        actionBar?.let { put("action_bar", it) }
        title?.let { put("title", it) }
        subtitle?.let { put("subtitle", it) }
    }
}

object Cues {
    const val EIGHTHS = 8
    const val MAX_CRACK = 9
    const val MAX_TEXT = 120

    /** [drawn] of [whole] pixels as the nearest eighth. */
    fun eighths(drawn: Int, whole: Int): Int = ((drawn.coerceIn(0, whole) * EIGHTHS + whole / 2) / whole)

    /** [raw] as one line of at most [MAX_TEXT] characters, as chat text is cut ([ChatBuffer.clip]), or null when nothing readable is left. */
    fun text(raw: String): String? = ChatBuffer.clip(raw.replace(UNPRINTABLE, " ").trim(), MAX_TEXT).takeIf { it.isNotEmpty() }

    private val UNPRINTABLE = Regex("[\\p{Cc}\\p{Z}\\u00a7]+")
}

/**
 * What one frame drew that a cue is read from, noted by the draw calls themselves and cleared when the next frame starts. Render thread only. It holds no
 * Minecraft type; [CueHooks] is the glue.
 */
internal class CueDraws {
    private val crackPositions = LongArray(MAX_CRACKS)
    private val crackStages = IntArray(MAX_CRACKS)
    private var cracks = 0
    var attack: AttackCue? = null
        private set

    private val drawnOverlays: MutableSet<Overlay> = EnumSet.noneOf(Overlay::class.java)
    val overlays: Set<Overlay>
        get() = drawnOverlays

    var actionBar: String? = null
        private set

    var title: String? = null
        private set

    var subtitle: String? = null
        private set

    fun reset() {
        cracks = 0
        attack = null
        drawnOverlays.clear()
        actionBar = null
        title = null
        subtitle = null
    }

    /** The overlay of the block at [position] (a packed block position) drawn at [stage]. */
    fun crackDrawn(position: Long, stage: Int) {
        if (cracks == MAX_CRACKS || stage !in 0..Cues.MAX_CRACK) return
        crackPositions[cracks] = position
        crackStages[cracks] = stage
        cracks += 1
    }

    /** The stage drawn on the block at [position], or null when no overlay was drawn on it. */
    fun crackAt(position: Long): Int? = (0 until cracks).lastOrNull { crackPositions[it] == position }?.let { crackStages[it] }

    /** A sprite drawn by a partial blit: [width] by [height] pixels of its [textureWidth] by [textureHeight]. Only the attack indicator's progress counts. */
    fun spriteDrawn(path: String, textureWidth: Int, textureHeight: Int, width: Int, height: Int) {
        attack =
            when (path) {
                CROSSHAIR_ATTACK -> AttackCue(AttackCue.Where.CROSSHAIR, Cues.eighths(width, textureWidth))
                HOTBAR_ATTACK -> AttackCue(AttackCue.Where.HOTBAR, Cues.eighths(height, textureHeight))
                else -> return
            }
    }

    fun overlayDrawn(overlay: Overlay) {
        drawnOverlays.add(overlay)
    }

    /** A texture overlay drawn over the screen at [alpha]: the powder snow's frost counts from [MIN_FROST_ALPHA], below which it cannot be made out. */
    fun textureOverlayDrawn(path: String, alpha: Float) {
        if (path == POWDER_SNOW && alpha >= MIN_FROST_ALPHA) overlayDrawn(Overlay.POWDER_SNOW)
    }

    fun actionBarDrawn(text: String) {
        actionBar = Cues.text(text)
    }

    fun titleDrawn(text: String) {
        title = Cues.text(text)
    }

    fun subtitleDrawn(text: String) {
        subtitle = Cues.text(text)
    }

    companion object {
        const val MAX_CRACKS = 32
        const val MIN_FROST_ALPHA = 0.1f
        const val CROSSHAIR_ATTACK = "hud/crosshair_attack_indicator_progress"
        const val HOTBAR_ATTACK = "hud/hotbar_attack_indicator_progress"
        const val POWDER_SNOW = "textures/misc/powder_snow_outline.png"
    }
}
