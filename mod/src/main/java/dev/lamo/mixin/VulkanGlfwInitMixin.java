package dev.lamo.mixin;

import dev.lamo.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * VulkanMod only (see LamoMixinPlugin). Its client initializer calls Platform.init(), which calls
 * glfwInit itself. Depending on entrypoint order that can be the first glfwInit, before the one in
 * GLX._initGlfw that GlxMixin guards. HiddenMode.beforeGlfwInit is idempotent, so running it before
 * both calls is safe.
 */
@Mixin(targets = "net.vulkanmod.config.Platform", remap = false)
public abstract class VulkanGlfwInitMixin {
 @Inject(method = "init", at = @At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwInit()Z", remap = false), remap = false, require = 1)
 private static void lamo$beforeGlfwInit(CallbackInfo ci) {
  HiddenMode.beforeGlfwInit();
 }
}
