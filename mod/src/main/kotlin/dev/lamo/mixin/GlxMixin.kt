@file:JvmName("GlxMixin")
@file:Mixin(GLX::class)

package dev.lamo.mixin

import com.mojang.blaze3d.platform.GLX
import dev.lamo.HiddenMode
import java.util.function.LongSupplier
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable

/** GLX._initGlfw is the only glfwInit call in 1.21.11; the hidden-mode setup must run right before it. */
@Inject(method = ["_initGlfw"], at = [At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwInit()Z")], require = 1)
private fun `lamo$beforeGlfwInit`(cir: CallbackInfoReturnable<LongSupplier>) {
    HiddenMode.beforeGlfwInit()
}
