package dev.lamo.mixin

import com.mojang.blaze3d.platform.Window
import dev.lamo.HiddenMode
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.Shadow
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.ModifyVariable
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** GLFW Cocoa reports backing pixels even when the Retina surface hint is disabled. */
@Mixin(value = [Window::class], priority = 1100)
abstract class WindowSizingMixin {
    @Shadow private var width: Int = 0
    @Shadow private var height: Int = 0
    @Shadow private var framebufferWidth: Int = 0
    @Shadow private var framebufferHeight: Int = 0

    @Inject(method = ["<init>"], at = [At("TAIL")], require = 1)
    private fun `lamo$onePixelPerPoint`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) {
            framebufferWidth = maxOf(1, width)
            framebufferHeight = maxOf(1, height)
        }
    }

    @ModifyVariable(method = ["onFramebufferResize"], at = [At("HEAD")], argsOnly = true, index = 3, require = 1)
    private fun `lamo$logicalWidth`(pixels: Int): Int = if (HiddenMode.enabled() && pixels > 0) maxOf(1, width) else pixels

    @ModifyVariable(method = ["onFramebufferResize"], at = [At("HEAD")], argsOnly = true, index = 4, require = 1)
    private fun `lamo$logicalHeight`(pixels: Int): Int = if (HiddenMode.enabled() && pixels > 0) maxOf(1, height) else pixels
}
