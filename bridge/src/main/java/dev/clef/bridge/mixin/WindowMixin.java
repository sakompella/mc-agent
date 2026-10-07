package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.Window;
import dev.clef.bridge.ClefBridge;
import dev.clef.bridge.MacActivation;
import org.lwjgl.glfw.GLFW;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.ModifyArg;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Keeps the GLFW window hidden when {@link ClefBridge#hiddenWindow()} is true. The GL context and
 * main render target are unaffected, so frames still render and can be read back.
 */
@Mixin(Window.class)
public abstract class WindowMixin {
 private static final String CREATE_WINDOW = "Lorg/lwjgl/glfw/GLFW;glfwCreateWindow(IILjava/lang/CharSequence;JJ)J";

 @Shadow private boolean fullscreen;
 @Shadow private boolean actuallyFullscreen;

 @Inject(method = "<init>", at = @At(value = "INVOKE", target = CREATE_WINDOW))
 private void clef$hideWindow(CallbackInfo ci) {
  if (!ClefBridge.hiddenWindow()) return;
  MacActivation.suppressActivation();
  GLFW.glfwWindowHint(GLFW.GLFW_VISIBLE, GLFW.GLFW_FALSE);
 }

 // glfwCreateWindow(width, height, title, monitor, share): index 3 is the fullscreen monitor.
 @ModifyArg(method = "<init>", at = @At(value = "INVOKE", target = CREATE_WINDOW), index = 3)
 private long clef$noFullscreenMonitor(long monitor) {
  return ClefBridge.hiddenWindow() ? 0L : monitor;
 }

 // setMode() always ends in glfwSetWindowMonitor, which can map the window on X11 even with a null
 // monitor. The constructor has already set x, y, width, height and the windowed* fields before it
 // calls setMode(), so skipping it keeps the requested size.
 @Inject(method = "setMode", at = @At("HEAD"), cancellable = true)
 private void clef$skipSetMode(CallbackInfo ci) {
  if (!ClefBridge.hiddenWindow()) return;
  fullscreen = false;
  actuallyFullscreen = false;
  ci.cancel();
 }

 @Inject(method = "toggleFullScreen", at = @At("HEAD"), cancellable = true)
 private void clef$noToggleFullscreen(CallbackInfo ci) {
  if (ClefBridge.hiddenWindow()) ci.cancel();
 }
}
