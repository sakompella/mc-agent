package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.Window;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.ModifyVariable;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** GLFW Cocoa reports backing pixels even when the Retina surface hint is disabled. */
@Mixin(value = Window.class, priority = 1100)
public abstract class WindowSizingMixin {
 @Shadow private int width;
 @Shadow private int height;
 @Shadow private int framebufferWidth;
 @Shadow private int framebufferHeight;

 @Inject(method = "<init>", at = @At("TAIL"), require = 1)
 private void clef$onePixelPerPoint(CallbackInfo ci) {
  if (HiddenMode.enabled()) {
   framebufferWidth = Math.max(1, width);
   framebufferHeight = Math.max(1, height);
  }
 }

 @ModifyVariable(method = "onFramebufferResize", at = @At("HEAD"), argsOnly = true, index = 3, require = 1)
 private int clef$logicalWidth(int pixels) {
  return HiddenMode.enabled() && pixels > 0 ? Math.max(1, width) : pixels;
 }

 @ModifyVariable(method = "onFramebufferResize", at = @At("HEAD"), argsOnly = true, index = 4, require = 1)
 private int clef$logicalHeight(int pixels) {
  return HiddenMode.enabled() && pixels > 0 ? Math.max(1, height) : pixels;
 }
}
