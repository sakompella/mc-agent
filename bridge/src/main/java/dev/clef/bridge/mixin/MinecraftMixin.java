package dev.clef.bridge.mixin;
import dev.clef.bridge.ClefBridge;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;
import dev.clef.bridge.HiddenMode;
@Mixin(Minecraft.class)
public class MinecraftMixin {
 private long clef$displayStart;
 @Inject(require=1, method="runTick", at=@At("HEAD"))
 private void clef$frameStart(boolean render, CallbackInfo ci) { ClefBridge.frameStart(); }
 @Inject(require=1, method="runTick", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V"))
 private void clef$capture(boolean render, CallbackInfo ci) { if(render) ClefBridge.capture(); clef$displayStart = System.nanoTime(); }
 @Inject(require=1, method="runTick", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V", shift=At.Shift.AFTER))
 private void clef$displayTime(boolean render, CallbackInfo ci) { ClefBridge.displayMs = (System.nanoTime() - clef$displayStart) / 1e6; }
 @Inject(require=1, method="tick", at=@At("HEAD"))
 private void clef$input(CallbackInfo ci) { ClefBridge.tick(); }
 @Inject(require=1, method="close", at=@At("HEAD"))
 private void clef$close(CallbackInfo ci) { ClefBridge.close(); }
 // Hidden windows never get OS focus. Report virtual focus so the game does not pause or throttle;
 // InputConstantsMixin keeps the "grabbed" mouse from touching the OS cursor.
 @Inject(require=1, method="isWindowActive", at=@At("HEAD"), cancellable=true)
 private void clef$virtualFocus(CallbackInfoReturnable<Boolean> cir) { if (HiddenMode.enabled()) cir.setReturnValue(true); }
 // The constructor has two native warning dialogs (tinyfd_messageBox); both would show a window.
 @Redirect(require=2, method="<init>", at=@At(value="INVOKE", target=HiddenMode.TINYFD_MESSAGE_BOX))
 private boolean clef$noStartupDialogs(CharSequence title, CharSequence message, CharSequence dialogType, CharSequence iconType, boolean defaultButton) {
  return HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton);
 }
}
