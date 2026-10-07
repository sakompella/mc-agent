package dev.clef.bridge.mixin;

import com.mojang.blaze3d.platform.FramerateLimitTracker;
import dev.clef.bridge.HiddenMode;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

/** Hidden clients use maxFps rather than OS inactivity or iconification. No OS focus is changed. */
@Mixin(FramerateLimitTracker.class)
public abstract class FramerateLimitMixin {
 @Inject(method = "getThrottleReason", at = @At("HEAD"), cancellable = true, require = 1)
 private void clef$noInactivityThrottle(CallbackInfoReturnable<FramerateLimitTracker.FramerateThrottleReason> cir) {
  if (HiddenMode.enabled()) cir.setReturnValue(FramerateLimitTracker.FramerateThrottleReason.NONE);
 }
}
