package dev.lamo.mixin;

import dev.lamo.HeightGridReader;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Gui.class)
public class GuiOverlayMixin {
 @Inject(require=1, method={"renderVignette", "renderConfusionOverlay"}, at=@At("HEAD"))
 private void lamo$beginTint(CallbackInfo ci) {
  HeightGridReader.beginScreenTint();
 }
 @Inject(require=1, method={"renderVignette", "renderConfusionOverlay"}, at=@At("RETURN"))
 private void lamo$endTint(CallbackInfo ci) {
  HeightGridReader.endScreenTint();
 }
 @Inject(require=1, method="renderPortalOverlay", at=@At("HEAD"))
 private void lamo$beginPortal(GuiGraphics graphics, float intensity, CallbackInfo ci) {
  HeightGridReader.portalDrawn(intensity);
  HeightGridReader.beginScreenTint();
 }
 @Inject(require=1, method="renderPortalOverlay", at=@At("RETURN"))
 private void lamo$endPortal(CallbackInfo ci) {
  HeightGridReader.endScreenTint();
 }
}
