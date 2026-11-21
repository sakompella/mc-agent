package dev.lamo.mixin

import dev.lamo.CueHooks
import dev.lamo.HeightGridReader
import dev.lamo.Overlay
import net.minecraft.client.DeltaTracker
import net.minecraft.client.gui.Gui
import net.minecraft.client.gui.GuiGraphics
import net.minecraft.network.chat.Component
import net.minecraft.resources.Identifier
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.Shadow
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(Gui::class)
class GuiOverlayMixin {
    @Shadow private var overlayMessageString: Component? = null

    @Shadow private var title: Component? = null

    @Shadow private var subtitle: Component? = null

    @Inject(require = 1, method = ["renderVignette", "renderConfusionOverlay"], at = [At("HEAD")])
    private fun `lamo$beginTint`(ci: CallbackInfo) {
        HeightGridReader.beginScreenTint()
    }

    @Inject(require = 1, method = ["renderVignette", "renderConfusionOverlay"], at = [At("RETURN")])
    private fun `lamo$endTint`(ci: CallbackInfo) {
        HeightGridReader.endScreenTint()
    }

    @Inject(require = 1, method = ["renderPortalOverlay"], at = [At("HEAD")])
    private fun `lamo$beginPortal`(graphics: GuiGraphics, intensity: Float, ci: CallbackInfo) {
        HeightGridReader.portalDrawn(intensity)
        CueHooks.overlay(Overlay.PORTAL)
        HeightGridReader.beginScreenTint()
    }

    @Inject(require = 1, method = ["renderPortalOverlay"], at = [At("RETURN")])
    private fun `lamo$endPortal`(ci: CallbackInfo) {
        HeightGridReader.endScreenTint()
    }

    @Inject(require = 1, method = ["renderTextureOverlay"], at = [At("HEAD")])
    private fun `lamo$textureOverlay`(graphics: GuiGraphics, texture: Identifier, alpha: Float, ci: CallbackInfo) {
        CueHooks.textureOverlay(texture, alpha)
    }

    @Inject(require = 1, method = ["renderOverlayMessage"], at = [At(value = "INVOKE", target = CueHooks.DRAW_BACKDROP_TEXT)])
    private fun `lamo$actionBarDrawn`(graphics: GuiGraphics, tracker: DeltaTracker, ci: CallbackInfo) {
        CueHooks.actionBar(overlayMessageString)
    }

    @Inject(require = 1, method = ["renderTitle"], at = [At(value = "INVOKE", target = CueHooks.DRAW_BACKDROP_TEXT, ordinal = 0)])
    private fun `lamo$titleDrawn`(graphics: GuiGraphics, tracker: DeltaTracker, ci: CallbackInfo) {
        CueHooks.title(title)
    }

    @Inject(require = 1, method = ["renderTitle"], at = [At(value = "INVOKE", target = CueHooks.DRAW_BACKDROP_TEXT, ordinal = 1)])
    private fun `lamo$subtitleDrawn`(graphics: GuiGraphics, tracker: DeltaTracker, ci: CallbackInfo) {
        CueHooks.subtitle(subtitle)
    }
}
