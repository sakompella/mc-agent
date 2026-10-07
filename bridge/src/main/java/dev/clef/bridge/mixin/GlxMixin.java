package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.GLX;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

import java.util.function.LongSupplier;

/** GLX._initGlfw is the only glfwInit call in 1.21.11; the hidden-mode setup must run right before it. */
@Mixin(GLX.class)
public abstract class GlxMixin {
 @Inject(method = "_initGlfw", at = @At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwInit()Z"), require = 1)
 private static void clef$beforeGlfwInit(CallbackInfoReturnable<LongSupplier> cir) {
  HiddenMode.beforeGlfwInit();
 }
}
