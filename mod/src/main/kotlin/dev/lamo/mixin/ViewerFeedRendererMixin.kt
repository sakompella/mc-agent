package dev.lamo.mixin

import dev.lamo.feed.ViewerFeed
import net.minecraft.client.renderer.LevelRenderer
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(LevelRenderer::class)
class ViewerFeedRendererMixin {
    /** Every block, section and range change reaches the renderer's dirty marks through this overload. */
    @Inject(require = 1, method = ["setSectionDirty(IIIZ)V"], at = [At("HEAD")])
    private fun `lamo$feedDirty`(sectionX: Int, sectionY: Int, sectionZ: Int, playerChanged: Boolean, ci: CallbackInfo) {
        ViewerFeed.sectionDirty(sectionX, sectionY, sectionZ)
    }
}
