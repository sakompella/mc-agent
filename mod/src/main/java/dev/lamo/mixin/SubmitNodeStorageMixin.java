package dev.lamo.mixin;

import com.mojang.blaze3d.vertex.PoseStack;
import dev.lamo.HeightGridReader;
import net.minecraft.client.model.geom.ModelPart;
import net.minecraft.client.renderer.SubmitNodeStorage;
import net.minecraft.client.renderer.feature.ModelFeatureRenderer;
import net.minecraft.client.renderer.rendertype.RenderType;
import net.minecraft.client.renderer.texture.TextureAtlasSprite;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(SubmitNodeStorage.class)
public class SubmitNodeStorageMixin {
 @Inject(require=1, method="submitModelPart", at=@At("HEAD"))
 private void lamo$armBounds(ModelPart part, PoseStack pose, RenderType type, int light, int overlay, TextureAtlasSprite sprite, boolean sheeted, boolean glint, int color, ModelFeatureRenderer.CrumblingOverlay crumble, int outline, CallbackInfo ci) {
  HeightGridReader.handPartDrawn(part, pose);
 }
}
