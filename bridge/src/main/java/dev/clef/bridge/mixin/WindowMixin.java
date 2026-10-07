package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.Window;
import com.mojang.blaze3d.platform.cursor.CursorType;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Final;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.ModifyArg;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * In hidden mode the GLFW window is created invisible and nothing may show, focus, resize to
 * fullscreen, re-icon or re-cursor it. The main render target still works, so frames render and
 * can be read back. Every injection is require = 1: a wrong target fails at load.
 *
 * <p>Shared by the OpenGL and VulkanMod renderers. VulkanMod @Overwrites setMode, toggleFullScreen,
 * updateVsync, updateDisplay, onResize and onFramebufferResize, and redirects every glfwWindowHint
 * call in the constructor. Priority 1100 makes Mixin apply this class after VulkanMod's (default
 * 1000), so the HEAD injections see the overwritten bodies. Renderer-specific vsync handling lives
 * in {@link WindowGlSwapIntervalMixin} and {@link WindowVulkanVsyncMixin}.
 */
@Mixin(value = Window.class, priority = 1100)
public abstract class WindowMixin {
 private static final String CREATE_WINDOW = "Lorg/lwjgl/glfw/GLFW;glfwCreateWindow(IILjava/lang/CharSequence;JJ)J";

 @Shadow @Final private long handle;

 @Inject(method = "<init>", at = @At(value = "INVOKE", target = CREATE_WINDOW), require = 1)
 private void clef$hiddenHints(CallbackInfo ci) {
  HiddenMode.beforeCreateWindow();
 }

 // glfwCreateWindow(width, height, title, monitor, share): index 3 is the fullscreen monitor.
 @ModifyArg(method = "<init>", at = @At(value = "INVOKE", target = CREATE_WINDOW), index = 3, require = 1)
 private long clef$noFullscreenMonitor(long monitor) {
  return HiddenMode.enabled() ? 0L : monitor;
 }

 @Inject(method = "<init>", at = @At("TAIL"), require = 1)
 private void clef$checkInvariants(CallbackInfo ci) {
  HiddenMode.afterCreateWindow(handle);
 }

 // setMode() always ends in glfwSetWindowMonitor. The constructor has already set position, size
 // and the windowed* fields, and setWindowed() stores its size before calling setMode(), so the
 // virtual size survives while the real window stays untouched.
 @Inject(method = "setMode", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$skipSetMode(CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "toggleFullScreen", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noToggleFullscreen(CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "updateFullscreen", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noUpdateFullscreen(CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "changeFullscreenVideoMode", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noFullscreenVideoMode(CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 // On macOS this calls NSApplication.setApplicationIconImage.
 @Inject(method = "setIcon", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noIcon(CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "selectCursor", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noCursorChange(CursorType cursor, CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 @Inject(method = "updateRawMouseInput", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noRawMouse(boolean enabled, CallbackInfo ci) {
  if (HiddenMode.enabled()) ci.cancel();
 }

 // Vanilla shows a native dialog before throwing WindowInitFailed; log to stderr instead.
 @Redirect(method = "bootCrash", at = @At(value = "INVOKE", target = HiddenMode.TINYFD_MESSAGE_BOX), require = 1)
 private static boolean clef$noBootCrashDialog(CharSequence title, CharSequence message, CharSequence dialogType, CharSequence iconType, boolean defaultButton) {
  return HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton);
 }
}
