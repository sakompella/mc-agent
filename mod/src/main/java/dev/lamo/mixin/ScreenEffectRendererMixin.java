package dev.lamo.mixin;

import com.mojang.blaze3d.vertex.PoseStack;
import dev.lamo.HeightGridReader;
import net.minecraft.client.renderer.MultiBufferSource;
import net.minecraft.client.renderer.ScreenEffectRenderer;
import net.minecraft.client.renderer.SubmitNodeCollector;
import net.minecraft.client.renderer.texture.TextureAtlasSprite;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ScreenEffectRenderer.class)
public class ScreenEffectRendererMixin {
 @Inject(require=1, method="renderTex", at=@At("HEAD"))
 private static void lamo$blockOverlay(TextureAtlasSprite sprite, PoseStack pose, MultiBufferSource buffers, CallbackInfo ci) {
  HeightGridReader.fullScreenOverlayDrawn();
 }
 @Inject(require=1, method="renderFire", at=@At("HEAD"))
 private static void lamo$fireOverlay(PoseStack pose, MultiBufferSource buffers, TextureAtlasSprite sprite, CallbackInfo ci) {
  HeightGridReader.fireDrawn();
 }
 @Inject(require=1, method="renderItemActivationAnimation", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/vertex/PoseStack;pushPose()V", ordinal=0))
 private void lamo$itemActivation(PoseStack pose, float tick, SubmitNodeCollector collector, CallbackInfo ci) {
  HeightGridReader.fullScreenOverlayDrawn();
 }
}
