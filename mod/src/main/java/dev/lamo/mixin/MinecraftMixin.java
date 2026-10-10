package dev.lamo.mixin;
import dev.lamo.Lamo;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;
import dev.lamo.HiddenMode;
@Mixin(Minecraft.class)
public class MinecraftMixin {
 private long lamo$displayStart;
 @Inject(require=1, method="runTick", at=@At("HEAD"))
 private void lamo$frameStart(boolean render, CallbackInfo ci) { Lamo.frameStart(); }
 @Inject(require=1, method="runTick", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V"))
 private void lamo$capture(boolean render, CallbackInfo ci) { if(render) Lamo.capture(); lamo$displayStart = System.nanoTime(); }
 @Inject(require=1, method="runTick", at=@At(value="INVOKE", target="Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V", shift=At.Shift.AFTER))
 private void lamo$displayTime(boolean render, CallbackInfo ci) { Lamo.displayMs = (System.nanoTime() - lamo$displayStart) / 1e6; }
 @Inject(require=1, method="tick", at=@At("HEAD"))
 private void lamo$input(CallbackInfo ci) { Lamo.tick(); }
 @Inject(require=1, method="close", at=@At("HEAD"))
 private void lamo$close(CallbackInfo ci) { Lamo.close(); }
 // Hidden windows never get OS focus. Report virtual focus so the game does not pause or throttle;
 // InputConstantsMixin keeps the "grabbed" mouse from touching the OS cursor.
 @Inject(require=1, method="isWindowActive", at=@At("HEAD"), cancellable=true)
 private void lamo$virtualFocus(CallbackInfoReturnable<Boolean> cir) { if (HiddenMode.enabled()) cir.setReturnValue(true); }
 // The constructor has two native warning dialogs (tinyfd_messageBox); both would show a window.
 @Redirect(require=2, method="<init>", at=@At(value="INVOKE", target=HiddenMode.TINYFD_MESSAGE_BOX))
 private boolean lamo$noStartupDialogs(CharSequence title, CharSequence message, CharSequence dialogType, CharSequence iconType, boolean defaultButton) {
  return HiddenMode.messageBox(title, message, dialogType, iconType, defaultButton);
 }
}
