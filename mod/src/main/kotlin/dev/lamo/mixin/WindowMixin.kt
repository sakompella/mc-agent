package dev.lamo.mixin

import com.mojang.blaze3d.platform.Window
import com.mojang.blaze3d.platform.cursor.CursorType
import dev.lamo.HiddenMode
import org.spongepowered.asm.mixin.Final
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.Shadow
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.ModifyArg
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * In hidden mode the GLFW window is created invisible and nothing may show, focus, resize to
 * fullscreen, re-icon or re-cursor it. The main render target still works, so frames render and
 * can be read back. Every injection is require = 1: a wrong target fails at load.
 *
 * Shared by the OpenGL and VulkanMod renderers. VulkanMod @Overwrites setMode, toggleFullScreen,
 * updateVsync, updateDisplay, onResize and onFramebufferResize, and redirects every glfwWindowHint
 * call in the constructor. Priority 1100 makes Mixin apply this class after VulkanMod's (default
 * 1000), so the HEAD injections see the overwritten bodies. Renderer-specific vsync handling lives
 * in [WindowGlSwapIntervalMixin] and [WindowVulkanVsyncMixin]; the static bootCrash redirect is in
 * WindowBootCrashMixin.
 */
@Mixin(value = [Window::class], priority = 1100)
abstract class WindowMixin {
    @Shadow
    @Final
    private var handle: Long = 0L

    @Inject(method = ["<init>"], at = [At(value = "INVOKE", target = HiddenMode.GLFW_CREATE_WINDOW)], require = 1)
    private fun `lamo$hiddenHints`(ci: CallbackInfo) {
        HiddenMode.beforeCreateWindow()
    }

    // glfwCreateWindow(width, height, title, monitor, share): index 3 is the fullscreen monitor.
    @ModifyArg(method = ["<init>"], at = [At(value = "INVOKE", target = HiddenMode.GLFW_CREATE_WINDOW)], index = 3, require = 1)
    private fun `lamo$noFullscreenMonitor`(monitor: Long): Long = if (HiddenMode.enabled()) 0L else monitor

    @Inject(method = ["<init>"], at = [At("TAIL")], require = 1)
    private fun `lamo$checkInvariants`(ci: CallbackInfo) {
        HiddenMode.afterCreateWindow(handle)
    }

    // setMode() always ends in glfwSetWindowMonitor. The constructor has already set position, size
    // and the windowed* fields, and setWindowed() stores its size before calling setMode(), so the
    // virtual size survives while the real window stays untouched.
    @Inject(method = ["setMode"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$skipSetMode`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    @Inject(method = ["toggleFullScreen"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noToggleFullscreen`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    @Inject(method = ["updateFullscreen"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noUpdateFullscreen`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    @Inject(method = ["changeFullscreenVideoMode"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noFullscreenVideoMode`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    // On macOS this calls NSApplication.setApplicationIconImage.
    @Inject(method = ["setIcon"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noIcon`(ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    @Inject(method = ["selectCursor"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noCursorChange`(cursor: CursorType, ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }

    @Inject(method = ["updateRawMouseInput"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noRawMouse`(enabled: Boolean, ci: CallbackInfo) {
        if (HiddenMode.enabled()) ci.cancel()
    }
}
