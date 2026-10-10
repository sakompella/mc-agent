package dev.lamo.mixin;

import com.mojang.blaze3d.platform.Window;
import dev.lamo.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyVariable;

/**
 * VulkanMod only (see LamoMixinPlugin). Its @Overwrite of updateVsync stores the flag and calls
 * Vulkan.setVsync, which picks the swapchain present mode. Forcing the argument to false keeps the
 * swapchain off FIFO, which would otherwise wait on a display the hidden window is not on.
 */
@Mixin(value = Window.class, priority = 1100)
public abstract class WindowVulkanVsyncMixin {
 @ModifyVariable(method = "updateVsync", at = @At("HEAD"), argsOnly = true, require = 1)
 private boolean lamo$noVsync(boolean vsync) {
  return !HiddenMode.enabled() && vsync;
 }
}
