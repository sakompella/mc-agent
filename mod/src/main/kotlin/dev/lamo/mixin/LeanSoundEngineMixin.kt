package dev.lamo.mixin

import net.minecraft.client.sounds.SoundEngine
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * Experimental, applied only with `-Dlamo.experimental.lean=true` (`LamoMixinPlugin`, `Lean`). The sound device is never opened, as on a host without one: the
 * engine stays unloaded, plays nothing, loads no sound buffers and its overlay draws no subtitles.
 */
@Mixin(SoundEngine::class)
class LeanSoundEngineMixin {
    @Inject(require = 1, method = ["loadLibrary"], at = [At("HEAD")], cancellable = true)
    private fun `lamo$leanNoDevice`(ci: CallbackInfo) {
        ci.cancel()
    }
}
