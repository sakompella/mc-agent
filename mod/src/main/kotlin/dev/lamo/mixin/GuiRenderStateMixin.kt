package dev.lamo.mixin

import dev.lamo.HeightGridReader
import net.minecraft.client.gui.render.state.BlitRenderState
import net.minecraft.client.gui.render.state.GuiElementRenderState
import net.minecraft.client.gui.render.state.GuiItemRenderState
import net.minecraft.client.gui.render.state.GuiRenderState
import net.minecraft.client.gui.render.state.GuiTextRenderState
import net.minecraft.client.gui.render.state.pip.PictureInPictureRenderState
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** Use vanilla's transformed GUI bounds, including text, icons, item models and full-screen overlays. */
@Mixin(GuiRenderState::class)
class GuiRenderStateMixin {
    @Inject(require = 1, method = ["submitGuiElement"], at = [At("HEAD")])
    private fun `lamo$submitGuiElement`(area: GuiElementRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }

    @Inject(require = 1, method = ["submitItem"], at = [At("HEAD")])
    private fun `lamo$submitItem`(area: GuiItemRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }

    @Inject(require = 1, method = ["submitText"], at = [At("HEAD")])
    private fun `lamo$submitText`(area: GuiTextRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }

    @Inject(require = 1, method = ["submitPicturesInPictureState"], at = [At("HEAD")])
    private fun `lamo$submitPicturesInPictureState`(area: PictureInPictureRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }

    @Inject(require = 1, method = ["submitBlitToCurrentLayer"], at = [At("HEAD")])
    private fun `lamo$submitBlitToCurrentLayer`(area: BlitRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }

    @Inject(require = 1, method = ["submitGlyphToCurrentLayer"], at = [At("HEAD")])
    private fun `lamo$submitGlyphToCurrentLayer`(area: GuiElementRenderState, ci: CallbackInfo) {
        HeightGridReader.guiDrawn(area)
    }
}
