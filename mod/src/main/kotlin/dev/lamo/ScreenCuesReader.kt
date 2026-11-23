package dev.lamo

import dev.lamo.mixin.LevelRendererAccessor
import net.minecraft.client.Minecraft
import net.minecraft.client.gui.screens.inventory.AbstractFurnaceScreen
import net.minecraft.client.multiplayer.ClientLevel
import net.minecraft.client.renderer.LevelRenderer
import net.minecraft.client.renderer.state.BlockBreakingRenderState
import net.minecraft.core.BlockPos
import net.minecraft.network.chat.Component
import net.minecraft.resources.Identifier
import net.minecraft.world.phys.BlockHitResult
import net.minecraft.world.phys.HitResult
import net.minecraft.world.phys.Vec3

/** The entry points of the draw hooks (the mixins), which note into [CueDraws] only while a screen-cues read is wanted. Render thread only. */
internal object CueHooks {
    /** LevelRenderer extracts the crack overlays of blocks within 32 blocks of the camera. */
    private const val CRACK_RANGE_SQUARED = 1024.0

    /** The text-drawing call of the action bar and of the title and subtitle, which the hooks in the Gui mixin sit before. */
    const val DRAW_BACKDROP_TEXT =
        "Lnet/minecraft/client/gui/GuiGraphics;drawStringWithBackdrop(Lnet/minecraft/client/gui/Font;Lnet/minecraft/network/chat/Component;IIII)V"

    private val draws = CueDraws()
    private var wanted = false

    /** What the frame drew since the last [frameStarted]. */
    fun drawn(): CueDraws = draws

    @JvmStatic
    fun frameStarted(wanted: Boolean) {
        this.wanted = wanted
        draws.reset()
    }

    @JvmStatic
    fun overlay(overlay: Overlay) {
        if (wanted) draws.overlayDrawn(overlay)
    }

    @JvmStatic
    fun sprite(sprite: Identifier, textureWidth: Int, textureHeight: Int, width: Int, height: Int) {
        if (wanted) draws.spriteDrawn(sprite.path, textureWidth, textureHeight, width, height)
    }

    @JvmStatic
    fun textureOverlay(texture: Identifier, alpha: Float) {
        if (wanted) draws.textureOverlayDrawn(texture.path, alpha)
    }

    @JvmStatic
    fun actionBar(text: Component?) {
        if (wanted && text != null) draws.actionBarDrawn(text.string)
    }

    @JvmStatic
    fun title(text: Component?) {
        if (wanted && text != null) draws.titleDrawn(text.string)
    }

    @JvmStatic
    fun subtitle(text: Component?) {
        if (wanted && text != null) draws.subtitleDrawn(text.string)
    }

    @JvmStatic
    fun cracks(states: List<BlockBreakingRenderState>) {
        if (wanted) for (state in states) draws.crackDrawn(state.blockPos.asLong(), state.progress)
    }

    /**
     * The lean client's [cracks]: those [renderer] would extract for the frame from its block destruction progress, within its range of the camera at [eye].
     */
    @JvmStatic
    fun undrawnCracks(level: ClientLevel, eye: Vec3, renderer: LevelRenderer) {
        if (!wanted) return
        val progress = (renderer as LevelRendererAccessor).`lamo$destructionProgress`()
        cracks(
            progress.long2ObjectEntrySet().mapNotNull { entry ->
                val pos = BlockPos.of(entry.longKey)
                val stages = entry.value
                if (stages.isEmpty() || pos.distToCenterSqr(eye.x, eye.y, eye.z) > CRACK_RANGE_SQUARED) null
                else BlockBreakingRenderState(level, pos, stages.last().progress)
            }
        )
    }
}

/**
 * The screen-cues read of the frame the game just drew (ADR-0030, drawn action cues). Render thread only. Cues come from what the frame's draw calls noted
 * ([CueHooks]) and, for the furnace, from the menu of the furnace screen that is open now; nothing is read from a world a screen does not show. In the world
 * and with chat open (the screens that draw the world and the HUD), the cues of the draw: the crack stage of the block under the crosshair only when the game
 * drew a crack overlay on it, which a full-screen overlay hides; the attack indicator, overlays and texts as drawn. With a furnace screen open, its flame and
 * arrow. With any other screen open, none.
 */
internal object ScreenCuesReader {
    private val timer = ReadTimer("Screen cues")

    fun read(mc: Minecraft): ScreenCuesReport? = timer.time {
        if (mc.player == null || mc.level == null || mc.overlay != null) return@time null
        val screen = mc.screen
        val kind = if (screen == null) ScreenKind.WORLD else ScreenReader.kindOf(screen.javaClass)
        val furnace = (screen as? AbstractFurnaceScreen<*>)?.menu?.let { FurnaceCue.drawn(it.isLit, it.litProgress, it.burnProgress) }
        if (!kind.showsHud) return@time ScreenCuesReport(null, null, emptySet(), furnace, null, null, null)
        val draws = CueHooks.drawn()
        ScreenCuesReport(crack(mc, draws), draws.attack, draws.overlays.toSet(), null, draws.actionBar, draws.title, draws.subtitle)
    }

    private fun crack(mc: Minecraft, draws: CueDraws): Int? {
        if (HeightGridReader.fullScreenDrawn()) return null
        val target = mc.hitResult as? BlockHitResult ?: return null
        return if (target.type == HitResult.Type.BLOCK) draws.crackAt(target.blockPos.asLong()) else null
    }
}
