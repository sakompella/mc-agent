@file:JvmName("DrawOnDemandSwapMixin")
@file:Mixin(RenderSystem::class)

package dev.lamo.mixin

import com.llamalad7.mixinextras.injector.v2.WrapWithCondition
import com.mojang.blaze3d.systems.RenderSystem
import dev.lamo.Lamo
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At

/** OpenGL only (see LamoMixinPlugin). A loop cycle that drew nothing has nothing to present; flipFrame still polls the window's events. */
@WrapWithCondition(method = ["flipFrame"], at = [At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwSwapBuffers(J)V", remap = false)], require = 1)
private fun `lamo$skipSwap`(window: Long): Boolean = Lamo.drawThisCycle
