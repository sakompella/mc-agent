package dev.lamo.mixin

import net.minecraft.client.Minecraft
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Redirect

/**
 * Experimental, applied only with `-Dlamo.experimental.fastTicks=true` (`LamoMixinPlugin`). Vanilla clamps the client tick to at least 50 ms, so a server
 * `/tick rate` above 20 speeds the world but not the player's own ticks (movement, mining, attacks). Dropping the clamp makes the client tick at the server's
 * rate; at 20 and below the rate's own milliseconds already win the clamp. Frozen without a step, the client keeps vanilla's 50 ms; `/tick step` ticks run at
 * the set rate.
 */
@Mixin(Minecraft::class)
class FastTicksMixin {
    @Redirect(require = 1, method = ["getTickTargetMillis"], at = [At(value = "INVOKE", target = "Ljava/lang/Math;max(FF)F")])
    private fun `lamo$unclampedTick`(baseMillis: Float, rateMillis: Float): Float = rateMillis
}
