package dev.clef.bridge.mixin;

import com.mojang.blaze3d.systems.RenderSystem;
import dev.clef.bridge.HiddenMode;
import java.util.concurrent.locks.LockSupport;
import org.lwjgl.glfw.GLFW;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;

/**
 * The frame limiter sleeps in glfwWaitEventsTimeout. For a hidden Accessory app, AppKit's event wait
 * oversleeps to about 100 ms, which pins the game at 10 FPS. In hidden mode, sleep with parkNanos
 * and poll events instead.
 */
@Mixin(RenderSystem.class)
public abstract class FrameLimiterSleepMixin {
 @Redirect(method = "limitDisplayFPS", at = @At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwWaitEventsTimeout(D)V", remap = false), require = 1)
 private static void clef$preciseSleep(double timeoutSeconds) {
  if (!HiddenMode.enabled()) {
   GLFW.glfwWaitEventsTimeout(timeoutSeconds);
   return;
  }
  LockSupport.parkNanos((long) (timeoutSeconds * 1_000_000_000L));
  GLFW.glfwPollEvents();
 }
}
