package dev.lamo.mixin

import dev.lamo.GameEventCapture
import net.minecraft.client.Minecraft
import net.minecraft.client.multiplayer.ClientPacketListener
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket
import org.spongepowered.asm.mixin.Mixin
import org.spongepowered.asm.mixin.injection.At
import org.spongepowered.asm.mixin.injection.Inject
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo

/** The server tells the client of each hit on an entity it can see; [GameEventCapture] keeps those on the player. */
@Mixin(ClientPacketListener::class)
abstract class ClientPacketListenerMixin {
    @Inject(require = 1, method = ["handleDamageEvent"], at = [At("TAIL")])
    private fun `lamo$damageEvent`(packet: ClientboundDamageEventPacket, ci: CallbackInfo) {
        GameEventCapture.hit(Minecraft.getInstance(), packet)
    }
}
