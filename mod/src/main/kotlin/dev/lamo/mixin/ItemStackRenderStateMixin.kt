package dev.lamo.mixin

import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.HeightGridReader
import net.minecraft.client.renderer.SubmitNodeCollector
import net.minecraft.client.renderer.item.ItemStackRenderState
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(ItemStackRenderState::class)
class ItemStackRenderStateMixin {
    @Inject(require = 1, method = ["submit"], at = [At("HEAD")])
    private fun `lamo$itemBounds`(pose: PoseStack, collector: SubmitNodeCollector, light: Int, overlay: Int, outline: Int, ci: CallbackInfo) {
        // Mixin merges this handler into ItemStackRenderState, so `this` is one at runtime. The nullable cast
        // keeps a kotlin.jvm.internal.Intrinsics null check out of the code merged into the Minecraft class.
        @Suppress("CAST_NEVER_SUCCEEDS")
        (this as ItemStackRenderState?)?.let { HeightGridReader.handItemDrawn(it, pose) }
    }
}
