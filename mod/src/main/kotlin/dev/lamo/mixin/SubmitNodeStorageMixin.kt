package dev.lamo.mixin

import com.mojang.blaze3d.vertex.PoseStack
import dev.lamo.HeightGridReader
import net.minecraft.client.model.geom.ModelPart
import net.minecraft.client.renderer.SubmitNodeStorage
import net.minecraft.client.renderer.feature.ModelFeatureRenderer
import net.minecraft.client.renderer.rendertype.RenderType
import net.minecraft.client.renderer.texture.TextureAtlasSprite
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Mixin(SubmitNodeStorage::class)
class SubmitNodeStorageMixin {
    @Inject(require = 1, method = ["submitModelPart"], at = [At("HEAD")])
    private fun `lamo$armBounds`(
        part: ModelPart,
        pose: PoseStack,
        type: RenderType,
        light: Int,
        overlay: Int,
        sprite: TextureAtlasSprite,
        sheeted: Boolean,
        glint: Boolean,
        color: Int,
        crumble: ModelFeatureRenderer.CrumblingOverlay,
        outline: Int,
        ci: CallbackInfo,
    ) {
        HeightGridReader.handPartDrawn(part, pose)
    }
}
