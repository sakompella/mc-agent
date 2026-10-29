package dev.lamo.mixin

import com.mojang.blaze3d.platform.FramerateLimitTracker
import dev.lamo.HiddenMode
import dev.lamo.Lamo
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable

/** Hidden clients use maxFps rather than OS inactivity or iconification. No OS focus is changed. */
@Mixin(FramerateLimitTracker::class)
abstract class FramerateLimitMixin {
    @Inject(method = ["getThrottleReason"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$noInactivityThrottle`(cir: CallbackInfoReturnable<FramerateLimitTracker.FramerateThrottleReason>) {
        if (HiddenMode.enabled()) cir.setReturnValue(FramerateLimitTracker.FramerateThrottleReason.NONE)
    }

    // With frames drawn on demand the loop runs at its own rate, whatever the options' frame cap says.
    @Inject(method = ["getFramerateLimit"], at = [At("HEAD")], cancellable = true, require = 1)
    private fun `lamo$onDemandLoopRate`(cir: CallbackInfoReturnable<Int>) {
        Lamo.loopFps()?.let(cir::setReturnValue)
    }
}
