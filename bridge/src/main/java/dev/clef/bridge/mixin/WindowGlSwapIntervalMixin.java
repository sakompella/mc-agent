package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.Window;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;

/**
 * OpenGL only (see ClefMixinPlugin). VulkanMod @Overwrites updateVsync without any glfwSwapInterval
 * call, so this injection would fail require = 1 there.
 */
@Mixin(value = Window.class, priority = 1100)
public abstract class WindowGlSwapIntervalMixin {
 // vsync waits on a display the hidden window is not on; always swap without waiting.
 @ModifyArg(method = "updateVsync", at = @At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwSwapInterval(I)V"), index = 0, require = 1)
 private int clef$noVsync(int interval) {
  return HiddenMode.enabled() ? 0 : interval;
 }
}
