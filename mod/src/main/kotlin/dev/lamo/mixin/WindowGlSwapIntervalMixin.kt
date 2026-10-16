package dev.lamo.mixin

import com.mojang.blaze3d.platform.Window
import dev.lamo.HiddenMode
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.ModifyArg

/**
 * OpenGL only (see LamoMixinPlugin). VulkanMod @Overwrites updateVsync without any glfwSwapInterval
 * call, so this injection would fail require = 1 there.
 */
@Mixin(value = [Window::class], priority = 1100)
abstract class WindowGlSwapIntervalMixin {
    // vsync waits on a display the hidden window is not on; always swap without waiting.
    @ModifyArg(method = ["updateVsync"], at = [At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwSwapInterval(I)V")], index = 0, require = 1)
    private fun `lamo$noVsync`(interval: Int): Int = if (HiddenMode.enabled()) 0 else interval
}
