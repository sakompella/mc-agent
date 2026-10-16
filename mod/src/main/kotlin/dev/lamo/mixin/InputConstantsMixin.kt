/*
 * The only callers of glfwSetCursorPos and glfwSetInputMode in 1.21.11. In hidden mode the game
 * may believe it has focus and "grab" the mouse, but the OS cursor is never moved or captured.
 */
@file:JvmName("InputConstantsMixin")
@file:Mixin(InputConstants::class)

package dev.lamo.mixin

import com.mojang.blaze3d.platform.InputConstants
import com.mojang.blaze3d.platform.Window
import dev.lamo.HiddenMode
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

@Inject(method = ["grabOrReleaseMouse"], at = [At("HEAD")], cancellable = true, require = 1)
private fun `lamo$noCursorGrab`(window: Window, mode: Int, x: Double, y: Double, ci: CallbackInfo) {
    if (HiddenMode.enabled()) ci.cancel()
}

@Inject(method = ["updateRawMouseInput"], at = [At("HEAD")], cancellable = true, require = 1)
private fun `lamo$noRawMouse`(window: Window, enabled: Boolean, ci: CallbackInfo) {
    if (HiddenMode.enabled()) ci.cancel()
}
