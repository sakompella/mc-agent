package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.InputConstants;
import com.mojang.blaze3d.platform.Window;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * The only callers of glfwSetCursorPos and glfwSetInputMode in 1.21.11. In hidden mode the game
 * may believe it has focus and "grab" the mouse, but the OS cursor is never moved or captured.
 */
@Mixin(InputConstants.class)
public abstract class InputConstantsMixin {
 @Inject(method = "grabOrReleaseMouse", at = @At("HEAD"), cancellable = true, require = 1)
 private static void clef$noCursorGrab(Window window, int mode, double x, double y, CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "updateRawMouseInput", at = @At("HEAD"), cancellable = true, require = 1)
 private static void clef$noRawMouse(Window window, boolean enabled, CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }
}
