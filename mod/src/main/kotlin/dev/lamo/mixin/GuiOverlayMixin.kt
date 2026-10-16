package dev.lamo.mixin

import dev.lamo.HeightGridReader
import net.minecraft.client.gui.Gui
import net.minecraft.client.gui.GuiGraphics
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(Gui::class)
class GuiOverlayMixin {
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
        HeightGridReader.beginScreenTint()
    }

    @Inject(require = 1, method = ["renderPortalOverlay"], at = [At("RETURN")])
    private fun `lamo$endPortal`(ci: CallbackInfo) {
        HeightGridReader.endScreenTint()
    }
}
