package dev.lamo.mixin

import net.minecraft.client.gui.screens.DeathScreen
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/**
 * The death screen adds no widgets: its Respawn and Title Screen buttons are never made, so neither is drawn nor can be pressed. The runtime respawns the
 * player.
 */
@Mixin(DeathScreen::class)
class DeathScreenMixin {
    @Inject(require = 1, method = ["init"], at = [At("HEAD")], cancellable = true)
    private fun `lamo$noButtons`(ci: CallbackInfo) {
        ci.cancel()
    }
}
