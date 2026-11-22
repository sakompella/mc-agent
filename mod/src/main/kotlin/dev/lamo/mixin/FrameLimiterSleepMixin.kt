@file:JvmName("FrameLimiterSleepMixin")
@file:Mixin(RenderSystem::class)

package dev.lamo.mixin

import com.mojang.blaze3d.systems.RenderSystem
import dev.lamo.HiddenFrameLimiter
import dev.lamo.HiddenMode
import dev.lamo.NANOS_PER_SECOND
import org.lwjgl.glfw.GLFW
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Redirect

/** Poll GLFW events after a blocking hidden-mode sleep, without AppKit's timed event wait. */
@Redirect(method = ["limitDisplayFPS"], at = [At(value = "INVOKE", target = "Lorg/lwjgl/glfw/GLFW;glfwWaitEventsTimeout(D)V", remap = false)], require = 1)
private fun `lamo$preciseSleep`(timeoutSeconds: Double) {
    if (!HiddenMode.enabled()) {
        GLFW.glfwWaitEventsTimeout(timeoutSeconds)
        return
    }
    HiddenFrameLimiter.sleep((timeoutSeconds * NANOS_PER_SECOND).toLong())
    GLFW.glfwPollEvents()
}
