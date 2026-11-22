package dev.lamo.mixin

import dev.lamo.Reconnector
import net.minecraft.client.Minecraft
import net.minecraft.client.multiplayer.ClientCommonPacketListenerImpl
import net.minecraft.network.DisconnectionDetails
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** The connection ended, from either side. Only one that ends while the player is in the world is reported. */
@Mixin(ClientCommonPacketListenerImpl::class)
abstract class ClientCommonPacketListenerMixin {
    @Inject(require = 1, method = ["onDisconnect"], at = [At("HEAD")])
    private fun `lamo$connectionEnded`(details: DisconnectionDetails, ci: CallbackInfo) {
        val mc = Minecraft.getInstance()
        if (mc.level == null) return
        Reconnector.lost(mc, mc.currentServer, details.reason().string, System.currentTimeMillis())
    }
}
