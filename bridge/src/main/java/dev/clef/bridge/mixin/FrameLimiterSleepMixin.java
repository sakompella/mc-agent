package dev.clef.bridge.mixin;

import com.mojang.blaze3d.systems.RenderSystem;
import dev.clef.bridge.HiddenMode;
import dev.clef.bridge.HiddenFrameLimiter;
import org.lwjgl.glfw.GLFW;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/** Poll GLFW events after a blocking hidden-mode sleep, without AppKit's timed event wait. */
@Mixin(RenderSystem.class)
public abstract class FrameLimiterSleepMixin {
 @Redirect(method = "limitDisplayFPS", at = @At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwWaitEventsTimeout(D)V", remap = false), require = 1)
 private static void clef$preciseSleep(double timeoutSeconds) {
  if (!HiddenMode.enabled()) {
   GLFW.glfwWaitEventsTimeout(timeoutSeconds);
   return;
  }
  HiddenFrameLimiter.sleep((long) (timeoutSeconds * 1_000_000_000L));
  GLFW.glfwPollEvents();
 }
}
