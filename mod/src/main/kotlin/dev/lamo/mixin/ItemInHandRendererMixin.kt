package dev.lamo.mixin

import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.HeightGridReader
import net.minecraft.client.player.LocalPlayer
import net.minecraft.client.renderer.ItemInHandRenderer
import net.minecraft.client.renderer.SubmitNodeCollector
import net.minecraft.world.item.ItemStack
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(ItemInHandRenderer::class)
class ItemInHandRendererMixin {
    @Inject(require = 1, method = ["renderHandsWithItems"], at = [At("HEAD")])
    private fun `lamo$handDrawn`(tick: Float, pose: PoseStack, collector: SubmitNodeCollector, player: LocalPlayer, light: Int, ci: CallbackInfo) {
        HeightGridReader.beginHands(tick)
    }

    @Inject(require = 1, method = ["renderHandsWithItems"], at = [At("RETURN")])
    private fun `lamo$handsDone`(tick: Float, pose: PoseStack, collector: SubmitNodeCollector, player: LocalPlayer, light: Int, ci: CallbackInfo) {
        HeightGridReader.endHands()
    }

    @Inject(require = 1, method = ["renderMap"], at = [At("HEAD")])
    private fun `lamo$mapDrawn`(pose: PoseStack, collector: SubmitNodeCollector, light: Int, item: ItemStack, ci: CallbackInfo) {
        HeightGridReader.fullScreenOverlayDrawn()
    }
}
